"""운영 Mac의 기존 launchd와 Cloudflare Tunnel을 사용해 준비된 배포로 교체한다."""

import json
import os
import plistlib
import re
import subprocess
import tempfile
import time
from pathlib import Path

ROOT = Path.home() / "Library/Application Support/SJYC"
PROD = ROOT / "production"
AGENTS = Path.home() / "Library/LaunchAgents"
DOMAIN = f"gui/{os.getuid()}"
SITE = "https://sjyc.efface.dev"
NODE = "/opt/homebrew/opt/node@24/bin/node"
TUNNEL = ROOT / "tunnel.yml"
SLOTS = {
    "Server": (("production-api", 4200), ("production-api-green", 4251)),
    "Client": (("web", 3200), ("web-green", 3251)),
}


def atomic(file, data):
    with tempfile.NamedTemporaryFile(dir=file.parent, delete=False) as out:
        out.write(data)
        out.flush()
        os.fsync(out.fileno())
    os.replace(out.name, file)


def capture(*args, timeout=30):
    return subprocess.check_output(args, text=True, timeout=timeout).strip()


def fetch(url):
    return capture("/usr/bin/curl", "-fsS", "--max-time", "9", "-H", "Cache-Control: no-cache", url)


def probe(repo, origin, sha=None):
    nonce = str(time.time_ns())
    if repo == "Server":
        data = json.loads(fetch(origin + "/api/v1/health?deploy=" + nonce))["data"]
        return data.get("status") == "ok" and (
            not sha
            or json.loads(fetch(origin + "/api/v1/health/deployment?deploy=" + nonce))["data"].get("revision")
            == sha
        )
    if sha and fetch(origin + "/.well-known/sjyc-release?deploy=" + nonce) != sha:
        return False
    return "중구청소년센터" in fetch(origin + "/?deploy=" + nonce)


def wait(check, seconds=50):
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        try:
            if check():
                return
        except (OSError, ValueError, KeyError, subprocess.SubprocessError):
            pass
        time.sleep(1)
    raise RuntimeError("서비스 준비 확인 시간 초과")


def conf(label):
    return AGENTS / ("dev.efface.sjyc." + label + ".plist")


def install_slot(repo, previous, target, release, sha):
    label, port = target
    config = plistlib.loads(conf(previous).read_bytes())
    suffix = "-green" if label.endswith("-green") else ""
    log = PROD / ("api" + suffix + ".log") if repo == "Server" else ROOT / ("web" + suffix + ".log")
    error_log = PROD / ("error" + suffix + ".log") if repo == "Server" else log
    config.update(
        Label=conf(label).stem,
        WorkingDirectory=str(release),
        StandardOutPath=str(log),
        StandardErrorPath=str(error_log),
    )
    env = config.setdefault("EnvironmentVariables", {})
    env.update(PORT=str(port), SJYC_DEPLOY_SHA=sha)
    if repo == "Server":
        config["ProgramArguments"] = [
            NODE,
            "--env-file=" + str(PROD / "api.env"),
            str(release / "dist/main.js"),
        ]
    else:
        env.update(HOSTNAME="127.0.0.1", NODE_ENV="production")
        config["ProgramArguments"] = [NODE, str(release / "server.js")]
    service = DOMAIN + "/" + conf(label).stem
    # Refresh only the inactive slot. Never unload the currently routed service.
    if subprocess.run(["launchctl", "print", service], check=False, capture_output=True).returncode == 0:
        subprocess.run(["launchctl", "bootout", service], check=True, timeout=30)
        wait(
            lambda: (
                subprocess.run(["launchctl", "print", service], check=False, capture_output=True).returncode
                != 0
            )
        )
    atomic(conf(label), plistlib.dumps(config))
    wait(
        lambda: (
            subprocess.run(
                ["launchctl", "bootstrap", DOMAIN, str(conf(label))], check=False, capture_output=True
            ).returncode
            == 0
        )
    )
    wait(lambda: probe(repo, "http://127.0.0.1:" + str(port), sha))


def active(repo, config):
    found = [
        s
        for s in SLOTS[repo]
        if len(re.findall(r"(?m)^\s*service: http://127\.0\.0\.1:" + str(s[1]) + r"\s*$", config)) == 1
    ]
    if len(found) != 1:
        raise RuntimeError("현재 운영 슬롯을 식별할 수 없습니다")
    return found[0]


def activate(repo, release, sha, eligible):
    original = TUNNEL.read_text()
    live = active(repo, original)
    target = next(s for s in SLOTS[repo] if s != live)
    try:
        already_live = probe(repo, SITE, sha)
    except (ValueError, KeyError, subprocess.SubprocessError):
        already_live = False
    if already_live:
        if repo == "Server":
            atomic(PROD / "active-api-slot", ("blue" if live == SLOTS[repo][0] else "green").encode())
        return
    install_slot(repo, live[0], target, release, sha)
    proposed = original.replace(
        "service: http://127.0.0.1:" + str(live[1]) + "\n",
        "service: http://127.0.0.1:" + str(target[1]) + "\n",
    )
    if active(repo, proposed) != target:
        raise RuntimeError("대기 슬롯 경로 검증 실패")
    arguments = plistlib.loads(conf("tunnel").read_bytes())["ProgramArguments"]
    config_arg = arguments.index("--config") + 1
    if Path(arguments[config_arg]) != TUNNEL:
        raise RuntimeError("운영 터널이 다른 설정 파일을 사용합니다")
    metrics = re.search(r"(?m)^metrics: (127\.0\.0\.1:\d+)$", original)
    if not metrics:
        raise RuntimeError("터널 metrics 주소를 찾을 수 없습니다")
    primary = "http://" + metrics[1] + "/ready"
    secondary_addr = "127.0.0.1:20259"

    def ready(url):
        return json.loads(fetch(url))["readyConnections"] > 0

    with tempfile.TemporaryDirectory(dir=PROD, prefix=".deploy-tunnel-") as temp:
        secondary = Path(temp) / "config.yml"
        secondary.write_text(proposed.replace("metrics: " + metrics[1], "metrics: " + secondary_addr))
        cmd = list(arguments)
        cmd[config_arg] = str(secondary)
        with (Path(temp) / "connector.log").open("w") as log:
            if TUNNEL.read_text() != original or not eligible():
                raise RuntimeError("대기 커넥터를 시작하기 전 main 또는 운영 경로가 변경되었습니다")
            with subprocess.Popen(cmd, stdout=log, stderr=log) as connector:
                try:
                    wait(lambda: connector.poll() is None and ready("http://" + secondary_addr + "/ready"))
                    if TUNNEL.read_text() != original or not eligible():
                        raise RuntimeError("전환 전에 운영 경로나 main 커밋이 변경되었습니다")
                    try:
                        atomic(TUNNEL, proposed.encode())
                        subprocess.run(
                            ["launchctl", "kickstart", "-k", DOMAIN + "/" + conf("tunnel").stem],
                            check=True,
                            timeout=25,
                        )
                        wait(lambda: ready(primary))
                        wait(lambda: probe(repo, SITE, sha))
                    except BaseException:
                        atomic(TUNNEL, original.encode())
                        subprocess.run(
                            ["launchctl", "kickstart", "-k", DOMAIN + "/" + conf("tunnel").stem],
                            check=True,
                            timeout=25,
                        )
                        wait(lambda: ready(primary))
                        raise
                finally:
                    connector.terminate()
                    try:
                        connector.wait(timeout=12)
                    except subprocess.TimeoutExpired:
                        connector.kill()
    # With only the primary connector left, confirm both the routed origin and its revision.
    try:
        wait(lambda: ready(primary) and probe(repo, SITE, sha))
    except BaseException:
        atomic(TUNNEL, original.encode())
        subprocess.run(
            ["launchctl", "kickstart", "-k", DOMAIN + "/" + conf("tunnel").stem], check=True, timeout=25
        )
        wait(lambda: ready(primary) and probe(repo, SITE))
        raise
    if repo == "Server":
        atomic(PROD / "active-api-slot", ("blue" if target == SLOTS[repo][0] else "green").encode())
