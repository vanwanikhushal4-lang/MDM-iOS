"""Apply or restore app launch restrictions in a named test simulator's own restriction store."""
import json
import os
from pathlib import Path
import plistlib
import re
import subprocess
import sys

os.umask(0o077)
device, mode, *apps = sys.argv[1:]
assert re.fullmatch(r"[0-9A-Fa-f-]{36}", device)
fleet = json.loads(subprocess.check_output(["xcrun", "simctl", "list", "devices", "-j"]))
selected = [d for group in fleet["devices"].values() for d in group if d["udid"] == device]
assert len(selected) == 1 and selected[0]["name"].startswith("Velox ") and selected[0]["state"] == "Booted"
assert mode in ("apply", "restore", "read")
catalog = json.loads(Path(__file__).with_name("catalog.json").read_text())
supported = set(catalog["system"]) | {"com.velox.simdemo." + app["id"] for app in catalog["managed"]}
assert set(apps) <= supported

build = Path(__file__).resolve().parents[1] / ".build/simulator-policy-demo"
settings = Path.home() / "Library/Developer/CoreSimulator/Devices" / device / "data/Library/UserConfigurationProfiles/EffectiveUserSettings.plist"
assert settings.is_file() and not settings.is_symlink()
backup = build / "native-baseline" / device / "EffectiveUserSettings.plist"
backup.parent.mkdir(parents=True, exist_ok=True)
current = plistlib.loads(settings.read_bytes())
if mode == "read":
    print(json.dumps(current))
    sys.exit()
if not backup.exists():
    with backup.open("xb") as file:
        file.write(plistlib.dumps(current, fmt=plistlib.FMT_BINARY))
original = plistlib.loads(backup.read_bytes())
baseline = original["union"]["blockedAppBundleIDs"]
current["union"]["blockedAppBundleIDs"] = baseline
if mode == "apply":
    current["union"]["blockedAppBundleIDs"] = {**baseline, "values": sorted(set(baseline.get("values", [])) | set(apps))}
temporary = settings.with_suffix(".velox-new")
previous = settings.read_bytes()
try:
    temporary.write_bytes(plistlib.dumps(current, fmt=plistlib.FMT_BINARY))
    temporary.chmod(settings.stat().st_mode & 0o777)
    temporary.replace(settings)
    helper = build / "NativePolicy"
    command = ["xcrun", "simctl", "spawn", device, str(helper)]
    result = subprocess.run(command, capture_output=True, text=True, check=True, timeout=90)
    reported = json.loads(result.stdout)
    expected = set(current["union"]["blockedAppBundleIDs"].get("values", []))
    assert expected & supported == set(reported) & supported, "iOS did not report the requested launch restrictions."
except Exception:
    settings.write_bytes(previous)
    subprocess.run(["xcrun", "simctl", "spawn", device, str(build / "NativePolicy")], capture_output=True, timeout=90)
    raise
print(json.dumps({"blocked": reported}))
