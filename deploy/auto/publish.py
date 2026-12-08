"""Consume successful main-push CI artifacts from three fixed SJYC repositories."""

import argparse
import datetime as dt
import fcntl
import hashlib
import json
import os
import plistlib
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import zipfile
from pathlib import Path

from slots import (
    NODE,
    PROD,
    ROOT,
    SITE,
    SLOTS,
    TUNNEL,
    activate,
    active,
    atomic,
    capture,
    conf,
    fetch,
    probe,
    wait,
)

WORK = ROOT / "auto-deploy"
RELEASES = ROOT / "releases"
REPOS = ("Server", "Client", "Mobile")
BASE = Path(__file__).resolve().parent
GH = "/opt/homebrew/bin/gh"
RUNTIME = "bbe8c557142a72c486265c8fd747f4ec73864290"
KST = dt.timezone(dt.timedelta(hours=9))


def github(repo, endpoint):
    return json.loads(capture(GH, "api", f"repos/efface-studio/SJYC-{repo}/" + endpoint))


def head(repo):
    sha = github(repo, "commits/main")["sha"]
    if not re.fullmatch("[a-f0-9]{40}", sha):
        raise ValueError("main SHA 형식 오류")
    return sha


def candidate(repo, sha):
    runs = github(
        repo, "actions/workflows/ci.yml/runs?branch=main&event=push&head_sha=" + sha + "&per_page=1"
    )["workflow_runs"]
    if not runs:
        return
    run = runs[0]
    name = "efface-studio/SJYC-" + repo
    if not (
        run["event"] == "push"
        and run["head_branch"] == "main"
        and run["head_sha"] == sha
        and (run.get("head_repository") or {}).get("full_name") == name
        and run["status"] == "completed"
        and run["conclusion"] == "success"
    ):
        return
    prs = github(repo, "commits/" + sha + "/pulls")
    pr = next(
        (
            p
            for p in prs
            if p["merged_at"]
            and p["base"]["ref"] == "main"
            and p["base"]["repo"]["full_name"] == name
            and p["merge_commit_sha"] == sha
        ),
        None,
    )
    if pr is None:
        return
    items = github(repo, f"actions/runs/{run['id']}/artifacts")["artifacts"]
    item = next((a for a in items if a["name"] == "production-" + sha and not a["expired"]), None)
    if item is None:
        raise RuntimeError("성공한 CI에 배포 파일이 없습니다")
    return {
        "sha": sha,
        "artifact": item["id"],
        "digest": item["digest"],
        "run": run["id"],
        "pr": pr["number"],
        "title": " ".join(pr["title"].split())[:200],
    }


def unpack(archive, destination):
    # data_filter confines relative symlinks/hard links (pnpm) to the empty directory.
    with tarfile.open(archive, "r:gz") as tar:
        members = tar.getmembers()
        if len(members) > 180000 or sum(m.size for m in members) > 3 * 1024**3:
            raise ValueError("배포 파일 크기 초과")
        tar.extractall(destination, members=members, filter="data")


def download(repo, job):
    sha = job["sha"]
    dest = RELEASES / f"auto-{repo.lower()}-{sha}"
    if dest.exists():
        if (dest / ".ci-artifact").read_text().strip() != job["digest"]:
            raise ValueError("기존 아카이브와 CI digest가 다릅니다")
        return dest
    with tempfile.TemporaryDirectory(dir=RELEASES, prefix=".download-") as temp:
        folder = Path(temp)
        archive = folder / "download.zip"
        with archive.open("wb") as out:
            subprocess.run(
                [GH, "api", f"repos/efface-studio/SJYC-{repo}/actions/artifacts/{job['artifact']}/zip"],
                stdout=out,
                check=True,
                timeout=360,
            )
        with archive.open("rb") as stream:
            digest = "sha256:" + hashlib.file_digest(stream, "sha256").hexdigest()
        if digest != job["digest"]:
            raise ValueError("GitHub Actions 아티팩트 무결성 오류")
        tgz = folder / "production.tgz"
        with zipfile.ZipFile(archive) as z:
            if z.namelist() != ["production.tgz"] or z.getinfo("production.tgz").file_size > 1024**3:
                raise ValueError("예상과 다른 CI 파일")
            with z.open("production.tgz") as src, tgz.open("wb") as out:
                shutil.copyfileobj(src, out)
        tree = folder / "release"
        tree.mkdir()
        unpack(tgz, tree)
        marker = tree / ("public/.well-known/sjyc-release" if repo == "Client" else "deployment-sha")
        if marker.read_text().strip() != sha:
            raise ValueError("패키지와 main 커밋이 다릅니다")
        (tree / ".ci-artifact").write_text(digest)
        tree.rename(dest)
    return dest


def migrations(release):
    current = active("Server", TUNNEL.read_text())
    previous = Path(plistlib.loads(conf(current[0]).read_bytes())["WorkingDirectory"])

    def scripts(folder):
        return {p.parent.name: p.read_text() for p in (folder / "prisma/migrations").glob("*/migration.sql")}

    old, new = scripts(previous), scripts(release)
    if not old or any(new.get(name) != sql for name, sql in old.items()):
        raise ValueError("기존 마이그레이션 삭제 또는 수정")
    added = sorted(new.keys() - old.keys())
    if not added:
        return
    for name in added:
        sql = re.sub(r"--[^\n]*|/\*.*?\*/", "", new[name], flags=re.DOTALL)
        statements = [v.strip() for v in sql.split(";") if v.strip()]
        if not statements or any(
            not re.match(
                r'(?is)^(CREATE (TABLE|TYPE|(?:UNIQUE )?INDEX)\s|ALTER TABLE\s+["\w.]+\s+ADD (COLUMN|CONSTRAINT)\s)',
                v,
            )
            or re.search(
                r"(?i)\b(DROP|TRUNCATE|DELETE|UPDATE|EXECUTE|FUNCTION|PROCEDURE|TRIGGER|RENAME|CASCADE|COPY|INSERT)\b",
                v,
            )
            for v in statements
        ):
            raise ValueError("별도 승인이 필요한 데이터 변경: " + name)
    subprocess.run(
        [
            NODE,
            "--env-file=" + str(PROD / "migrate.env"),
            str(release / "node_modules/prisma/build/index.js"),
            "migrate",
            "deploy",
            "--schema",
            str(release / "prisma/schema.prisma"),
        ],
        cwd=release,
        check=True,
        timeout=180,
    )


def ios(repo, release, job):
    # Before publishing, require the live API version that supports this format.
    status = json.loads(fetch(SITE + "/api/v1/health/deployment"))["data"]
    if status.get("userIosOta") != 1:
        raise RuntimeError("운영 API의 iOS 단일 발행 지원을 기다립니다")
    note = re.sub(r"^🔀\s*::\s*\(#\d+\)\s*", "", job["title"]) or "유저앱 업데이트"
    if head(repo) != job["sha"]:
        raise RuntimeError("main이 변경되어 이전 OTA 발행을 중단합니다")
    ident = capture(
        NODE,
        str(BASE / "ios.mjs"),
        str(release),
        str(PROD / "ota"),
        str(ROOT / "ota-production-signing"),
        job["sha"],
        RUNTIME,
        note,
        timeout=120,
    )
    headers = [
        "-H",
        "expo-platform: ios",
        "-H",
        "x-sjyc-flavor: user",
        "-H",
        "expo-channel-name: production",
        "-H",
        "expo-runtime-version: " + RUNTIME,
    ]
    folder = PROD / "ota/user-ios-releases" / job["sha"]

    def live():
        with tempfile.TemporaryDirectory(dir=WORK) as temp:
            h, b = Path(temp) / "headers", Path(temp) / "manifest"
            url = SITE + "/api/v1/ota/manifest"
            subprocess.run(
                ["curl", "-fsS", "--max-time", "12", *headers, "-D", str(h), "-o", str(b), url], check=True
            )
            if b.read_bytes() != (folder / "user-ios.json").read_bytes():
                return False
            signature = (folder / "user-ios.sig").read_text()
            if f'sig="{signature}"' not in h.read_text():
                return False
            m = json.loads(b.read_bytes())
            expected = hashlib.sha256(
                (PROD / "ota/assets" / m["launchAsset"]["url"].split("/")[-1]).read_bytes()
            ).digest()
            asset = subprocess.check_output(["curl", "-fsS", "--max-time", "30", m["launchAsset"]["url"]])
            return (
                m["id"] == ident
                and hashlib.sha256(asset).digest() == expected
                and capture(
                    "curl",
                    "-fsS",
                    "--max-time",
                    "12",
                    *headers,
                    "-H",
                    "expo-current-update-id: " + ident,
                    "-o",
                    "/dev/null",
                    "-w",
                    "%{http_code}",
                    url,
                )
                == "204"
            )

    wait(live, 30)
    return "유저앱 iOS 빌드 3 · OTA " + ident + " · 공개 매니페스트 서명, 실행 파일 및 적용 후 HTTP 204 확인"


def release_notes(repo, job, save):
    name = "efface-studio/SJYC-" + repo
    sha = job["sha"]
    if not job.get("tag"):
        day = dt.datetime.now(KST).date().isoformat()
        refs = github(repo, "git/matching-refs/tags/" + day + ".")
        numbers = [
            int(r["ref"].rsplit(".", 1)[1])
            for r in refs
            if re.fullmatch(r"refs/tags/" + day + r"\.\d+", r["ref"])
        ]
        job["tag"] = f"{day}.{max(numbers, default=0) + 1}"
        save()
    tag = job["tag"]
    notes = f"## 변경 사항\n\n{job['title']}\n\n## 운영 배포 확인\n\n{job['verified']}\n\n[관련 PR #{job['pr']}](https://github.com/{name}/pull/{job['pr']}) · [CI 실행](https://github.com/{name}/actions/runs/{job['run']})\n"
    found = subprocess.run(
        [GH, "release", "view", tag, "-R", name, "--json", "body,targetCommitish,isDraft"],
        check=False,
        capture_output=True,
        text=True,
    )
    if found.returncode == 0:
        record = json.loads(found.stdout)
        ref = github(repo, "commits/" + tag)["sha"]
        if ref != sha or record["isDraft"] or record["body"].strip() != notes.strip():
            raise RuntimeError("같은 태그에 다른 릴리스가 있습니다: " + tag)
        return
    with tempfile.NamedTemporaryFile(mode="w", dir=WORK) as f:
        f.write(notes)
        f.flush()
        subprocess.run(
            [
                GH,
                "release",
                "create",
                tag,
                "-R",
                name,
                "--target",
                sha,
                "--title",
                tag + " · " + job["title"],
                "--notes-file",
                f.name,
            ],
            check=True,
            timeout=45,
        )


def report(repo, job, status, save):
    if job.get("reported") == status:
        return
    name = "efface-studio/SJYC-" + repo
    url = (
        f"https://github.com/{name}/releases/tag/{job['tag']}"
        if status == "success"
        else f"https://github.com/{name}/actions/runs/{job['run']}"
    )
    desc = {
        "pending": "운영 배포 확인 중",
        "error": "운영 검증 실패 · Mac에서 재시도 예정",
        "success": "운영 배포 검증 완료",
    }
    subprocess.run(
        [
            GH,
            "api",
            "--silent",
            "--method",
            "POST",
            f"repos/{name}/statuses/{job['sha']}",
            "-f",
            "context=deploy/production-mac",
            "-f",
            "state=" + status,
            "-f",
            "target_url=" + url,
            "-f",
            "description=" + desc[status],
        ],
        check=True,
        timeout=30,
    )
    job["reported"] = status
    save()


def prune_files(repo, keep):
    # Only archives unpacked by this publisher are eligible, never pre-existing releases.
    paths = sorted(
        (
            p
            for p in RELEASES.glob("auto-" + repo.lower() + "-*")
            if re.fullmatch("auto-" + repo.lower() + r"-[0-9a-f]{40}", p.name)
            and not p.is_symlink()
            and (p / ".ci-artifact").is_file()
        ),
        key=lambda p: p.stat().st_mtime,
        reverse=True,
    )
    protected = {keep, *paths[:3]}
    for label, _ in SLOTS.get(repo, ()):
        if conf(label).is_file():
            protected.add(Path(plistlib.loads(conf(label).read_bytes())["WorkingDirectory"]))
    for p in paths:
        if p not in protected:
            shutil.rmtree(p)


def process(repo, state, save):
    item = state[repo]
    sha = head(repo)
    job = item.get("pending")
    if not job or (not job.get("verified") and job["sha"] != sha):
        if sha == item["last"]:
            return
        job = candidate(repo, sha)
        if not job:
            return
        item["pending"] = job
        save()
    if not job.get("verified"):
        if not job.get("reported"):
            report(repo, job, "pending", save)
        folder = download(repo, job)

        def eligible():
            return head(repo) == job["sha"]

        if not eligible():
            return
        if repo == "Mobile":
            job["verified"] = ios(repo, folder, job)
        else:
            if repo == "Server":
                migrations(folder)
            activate(repo, folder, job["sha"], eligible)
            wait(lambda: probe(repo, SITE, job["sha"]))
            job["verified"] = (
                "운영 API의 DB·Redis 헬스체크와 배포 커밋 확인"
                if repo == "Server"
                else "운영 사용자·관리자 웹의 배포 커밋과 홈페이지 응답 확인"
            )
        save()
    release_notes(repo, job, save)
    report(repo, job, "success", save)
    prune_files(repo, RELEASES / f"auto-{repo.lower()}-{job['sha']}")
    item["last"] = job["sha"]
    item.pop("pending")
    save()
    print(repo, job["sha"], job["tag"], flush=True)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--initialize", action="store_true")
    args = parser.parse_args()
    os.umask(0o077)
    WORK.mkdir(mode=0o700, exist_ok=True)
    with (WORK / "lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return 0
        file = WORK / "state.json"
        if args.initialize:
            if file.exists():
                return 0
            # Seed explicitly from the three verified deployed commits; never skip a later merge.
            initial = {
                "Server": "612bae553c3863f67b3a810b6fa58eb77db34ae2",
                "Client": "9f6eb5efd64540f8fa1d5559f28befb9f332322e",
                "Mobile": "f5d059a7453e694dd3fc6192b094f9841160a599",
            }
            atomic(file, json.dumps({k: {"last": v} for k, v in initial.items()}).encode())
            return 0
        state = json.loads(file.read_text())

        def save():
            atomic(file, json.dumps(state, ensure_ascii=False, indent=2).encode())

        failed = False
        for repo in REPOS:
            try:
                process(repo, state, save)
            except (
                OSError,
                ValueError,
                RuntimeError,
                LookupError,
                tarfile.TarError,
                zipfile.BadZipFile,
                subprocess.SubprocessError,
            ) as exc:
                failed = True
                job = state[repo].get("pending")
                if job:
                    try:
                        report(repo, job, "error", save)
                    except subprocess.SubprocessError:
                        pass
                print(
                    dt.datetime.now(KST).isoformat(),
                    repo,
                    type(exc).__name__,
                    str(exc),
                    file=sys.stderr,
                    flush=True,
                )
        return int(failed)


if __name__ == "__main__":
    sys.exit(main())
