"""Exercise the running Velox simulator demo. This removes and restores the disposable Team Inbox app."""
import json
from pathlib import Path
import subprocess
import sys
import time
from urllib.request import Request, urlopen

device = sys.argv[1]
root = Path(__file__).resolve().parents[1] / ".build/simulator-policy-demo"
proof = root / "evidence"
proof.mkdir(exist_ok=True)
names = {d["udid"]: d["name"] for entries in json.loads(subprocess.check_output(
    ["xcrun", "simctl", "list", "devices", "-j"]))["devices"].values() for d in entries if d["state"] == "Booted"}
assert names.get(device, "").startswith("Velox "), "Select a booted Velox test simulator."
with urlopen("http://127.0.0.1:18579/status", timeout=5) as response:
    status = json.load(response)
if status["simulator"] != device:
    raise SystemExit(f"The demo service is connected to {status['name']}, not the requested simulator.")
if not status["booted"]:
    raise SystemExit(f"Open {status['name']} in Simulator before running the checks.")

def sim(command, *args, required=True):
    result = subprocess.run(["xcrun", "simctl", command, device, *args], capture_output=True, text=True, timeout=90)
    if required and result.returncode:
        raise RuntimeError(result.stderr)
    return result

def bundle(role):
    return "com.velox.simdemo." + role

events = []
def policy(name):
    request = Request("http://127.0.0.1:18579/action/" + name, method="POST", headers={"X-Velox-Demo": "1"})
    with urlopen(request, timeout=120) as response:
        receipt = json.load(response)
    assert receipt["status"] == "acknowledged"
    events.append(receipt)
    print(name, receipt["status"], flush=True)

def doc(role, name):
    container = sim("get_app_container", bundle(role), "data").stdout.strip()
    return Path(container) / "Documents" / name

def wait_for(file, text, previous):
    deadline = time.monotonic() + 120
    while time.monotonic() < deadline:
        if file.exists() and file.stat().st_mtime_ns != previous and file.read_text() == text:
            return
        time.sleep(.2)
    actual = file.read_text() if file.exists() else "(missing)"
    raise RuntimeError(f"Expected {text!r} at {file.name}, found {actual!r}")

def mtime(file):
    return file.stat().st_mtime_ns if file.exists() else None

def transfer(source, dest, expected, blocked=False):
    result = doc(source if blocked else dest, "LastAction.txt")
    received = doc(dest, "Received.txt")
    previous, file_time = mtime(result), mtime(received)
    print(f"Opening {source} to {dest}. Accept Open on the simulator if iOS prompts.", flush=True)
    subprocess.run(["xcrun", "simctl", "launch", "--terminate-running-process", device, bundle(source),
                    "-SendDemoSampleTo", dest], capture_output=True, check=True, timeout=90)
    wait_for(result, expected, previous)
    if blocked:
        assert mtime(received) == file_time
    else:
        text = "Personal sample · Pick up the parcel." if source == "personal" else "Velox work sample · Review the warehouse inventory on Friday."
        assert received.read_text() == text and mtime(received) != file_time
    events.append(dict(source=source, destination=dest, outcome=expected))
    print(source, "to", dest, expected, flush=True)

def shot(name):
    time.sleep(.45)
    sim("io", "screenshot", str(proof / (name + ".png")))

policy("unlock")
policy("allowMaps")
policy("install")
assert sim("launch", bundle("team")).returncode == 0
policy("remove")
assert sim("get_app_container", bundle("team"), "app", required=False).returncode != 0
failure = sim("launch", bundle("team"), required=False)
assert failure.returncode != 0 and bundle("team") in failure.stderr, failure.stderr
events.append(dict(test="Launch removed Team Inbox", result=failure.stderr.strip()))
policy("install")
assert sim("launch", bundle("team")).returncode == 0
events.append(dict(test="Launch restored Team Inbox", result="Launched"))
policy("allow")
transfer("work", "personal", "Received from Work Files.")
shot("01-allowed")
policy("restrict")
transfer("work", "personal", "Policy blocked sharing to Personal Notes.", True)
shot("02-blocked")
transfer("work", "team", "Received from Work Files.")
shot("03-work-to-team")
transfer("personal", "work", "Received from Personal Notes.")
policy("reverse")
transfer("personal", "work", "Policy blocked sharing to Work Files.", True)
policy("lock")
assert sim("get_app_container", bundle("work"), "app").returncode == 0
denied = sim("launch", bundle("work"), required=False)
assert denied.returncode != 0 and "restricted" in denied.stderr.lower(), denied.stderr
events.append(dict(test="iOS blocked launching Work Files", result=denied.stderr.strip()))
shot("04-access-blocked")
policy("unlock")
assert sim("launch", bundle("work")).returncode == 0
policy("blockMaps")
denied = sim("launch", "com.apple.Maps", required=False)
assert denied.returncode != 0 and "restricted" in denied.stderr.lower(), denied.stderr
events.append(dict(test="iOS blocked launching Apple Maps", result=denied.stderr.strip()))
policy("allowMaps")
assert sim("launch", "com.apple.Maps").returncode == 0
events.append(dict(test="iOS restored Apple Maps launch", result="Launched"))
policy("allow")
transfer("work", "personal", "Received from Work Files.")
policy("restrict")
transfer("work", "personal", "Policy blocked sharing to Personal Notes.", True)
(proof / "results.json").write_text(json.dumps(events, indent=2))
print("Verified native installation, removal, iOS launch restrictions and restoration, and app-enforced document sharing.", flush=True)
