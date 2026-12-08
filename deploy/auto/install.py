"""Install the reviewed publisher on the production Mac, without replacing its deploy state."""

import os
import plistlib
import subprocess
import tempfile
import time
from pathlib import Path

PYTHON = "/opt/homebrew/bin/python3"
LABEL = "dev.efface.sjyc.auto-deploy"
root = Path.home() / "Library/Application Support/SJYC/auto-deploy"
root.mkdir(mode=0o700, parents=True, exist_ok=True)
source = Path(__file__).resolve().parent
target = root / "bin"
target.mkdir(mode=0o700, exist_ok=True)
for name in ("slots.py", "ios.mjs", "publish.py"):
    with tempfile.NamedTemporaryFile(dir=target, delete=False) as f:
        f.write((source / name).read_bytes())
    os.replace(f.name, target / name)
subprocess.run([PYTHON, str(target / "publish.py"), "--initialize"], check=True)
domain = f"gui/{os.getuid()}"
plist = Path.home() / "Library/LaunchAgents" / (LABEL + ".plist")
config = {
    "Label": LABEL,
    "ProgramArguments": [PYTHON, str(target / "publish.py")],
    "WorkingDirectory": str(root),
    "EnvironmentVariables": {
        "PATH": "/opt/homebrew/opt/node@24/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"
    },
    "Umask": 0o077,
    "RunAtLoad": True,
    "StartInterval": 120,
    "StandardOutPath": str(root / "deploy.log"),
    "StandardErrorPath": str(root / "errors.log"),
}
encoded = plistlib.dumps(config)
loaded = (
    subprocess.run(["launchctl", "print", domain + "/" + LABEL], check=False, capture_output=True).returncode
    == 0
)
if not loaded or not plist.exists() or plist.read_bytes() != encoded:
    if loaded:
        subprocess.run(["launchctl", "bootout", domain + "/" + LABEL], check=True)
    with tempfile.NamedTemporaryFile(dir=plist.parent, delete=False) as f:
        f.write(encoded)
    os.replace(f.name, plist)
    for i in range(15):
        p = subprocess.run(["launchctl", "bootstrap", domain, str(plist)], check=False, capture_output=True)
        if p.returncode == 0:
            break
        if i == 14:
            p.check_returncode()
        time.sleep(1)
print(LABEL, root)
