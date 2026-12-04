"""Build the Simulator sample apps and restriction notice."""
import json
import platform
import plistlib
from pathlib import Path
import shutil
import subprocess
import zlib
import struct

here = Path(__file__).resolve().parent
out = here.parent / ".build/simulator-policy-demo/apps"
out.mkdir(parents=True, exist_ok=True)
subprocess.run(["xcrun", "--sdk", "iphonesimulator", "clang", "-target",
                f"{platform.machine()}-apple-ios18.0-simulator", "-fobjc-arc", "-fmodules",
                "-framework", "UIKit", "-framework", "Foundation", str(here / "Workspace.m"), str(here / "BlockNotice.m"),
                "-o", str(out / "Workspace")], check=True)
subprocess.run(["xcrun", "--sdk", "iphonesimulator", "clang", "-target",
                f"{platform.machine()}-apple-ios18.0-simulator", "-fobjc-arc", "-framework", "Foundation",
                str(here / "NativePolicy.m"), "-o", str(out.parent / "NativePolicy")], check=True)
# A file glyph on each role's own color, rendered at the native icon scale.
def icon(size, color):
    rows = bytearray()
    for y in range(size):
        rows.append(0)
        for x in range(size):
            u, v = x / size, y / size
            paper = .29 < u < .71 and .21 < v < .80 and (u < .56 or u - .56 < v - .21)
            line = .36 < u < .63 and (.48 < v < .53 or .61 < v < .66)
            rows.extend((248, 251, 252) if paper and not line else color)
    def chunk(kind, data):
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", size, size, 8, 2, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(rows)) + chunk(b"IEND", b""))

managed = json.loads((here / "catalog.json").read_text())["managed"]
personal = dict(id="personal", name="Personal Notes", color=[151, 80, 37], sample="Pick up the parcel.")
notice = dict(id="notice", name="Velox Access", color=[16, 48, 36], sample="")
sharing = {app["id"]: app["name"] for app in [*managed, personal]}
for entry in [*managed, personal, notice]:
    role, name, color = (entry[key] for key in ("id", "name", "color"))
    app = out / (role + ".app")
    app.mkdir(exist_ok=True)
    shutil.copy2(out / "Workspace", app / "Workspace")
    for scale in (2, 3):
        (app / f"AppIcon60x60@{scale}x.png").write_bytes(icon(60 * scale, color))
    (app / "Info.plist").write_bytes(plistlib.dumps(dict(
        CFBundleIdentifier=f"com.velox.simdemo.{role}", CFBundleExecutable="Workspace", CFBundleName=name,
        CFBundleDisplayName=name, CFBundleVersion="1", CFBundleShortVersionString="1.0", CFBundlePackageType="APPL",
        CFBundleSupportedPlatforms=["iPhoneSimulator"], MinimumOSVersion="18.0", UIDeviceFamily=[1, 2],
        LSRequiresIPhoneOS=True, UILaunchScreen={}, DemoRole=role, DemoShares=sharing, DemoSample=entry["sample"],
        CFBundleIcons={"CFBundlePrimaryIcon": {"CFBundleIconFiles": ["AppIcon60x60"]}},
        CFBundleURLTypes=[{"CFBundleURLSchemes": [f"veloxdemo-{role}"]}])) )
    subprocess.run(["codesign", "--force", "--sign", "-", str(app)], check=True)
print(out)
