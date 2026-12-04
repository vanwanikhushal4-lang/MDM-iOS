"""Bundle the Apple console's Angular template with its controller."""
from base64 import b64encode
from hashlib import sha256
import json
from pathlib import Path
import re

COMPONENT = "app/components/apple-mdm/apple-mdm."
SCRIPT = COMPONENT + "js"
STYLES = COMPONENT + "css"
TEMPLATE = COMPONENT + "html"


def bundled_app_icons():
    assets = Path(__file__).resolve().parents[1] / "ios/Agent/Assets.xcassets"
    paths = {
        icon.parent.name.removeprefix("work-app-").removesuffix(".imageset"): icon
        for icon in sorted(assets.glob("work-app-*.imageset/icon.png"))
    }
    paths["com.velox.mdm.agent"] = assets / "AppIcon.appiconset/Icon.png"
    paths.update({icon.stem: icon for icon in sorted(Path(__file__).with_name("app-icons").glob("*.png"))})
    return {bundle: "data:image/png;base64," + b64encode(icon.read_bytes()).decode("ascii")
            for bundle, icon in paths.items()}


def bundle_controller(controller, template):
    return controller + (
        "\nangular.module('headwind-kiosk')\n"
        f"    .constant('appleBundledAppIcons', {json.dumps(bundled_app_icons())})\n"
        "    .run(['$templateCache', function ($templateCache) {\n"
        f"    $templateCache.put({json.dumps(TEMPLATE)}, {json.dumps(template.decode('utf-8'))});\n"
        "}]);\n"
    ).encode("utf-8")


def version_index(index, script, styles):
    for asset, content in ((SCRIPT, script), (STYLES, styles)):
        version = sha256(content).hexdigest()[:12]
        index = re.sub(re.escape(asset) + r"(?:\?v=[a-f0-9]+)?", f"{asset}?v={version}", index)
    return index


def normalize_content_template(content):
    return re.sub(re.escape(TEMPLATE) + r"\?v=[a-f0-9]+", TEMPLATE, content)
