"""Bundle the Apple console's Angular template with its controller."""
from hashlib import sha256
import json
import re

COMPONENT = "app/components/apple-mdm/apple-mdm."
SCRIPT = COMPONENT + "js"
STYLES = COMPONENT + "css"
TEMPLATE = COMPONENT + "html"


def bundle_controller(controller, template):
    return controller + (
        "\nangular.module('headwind-kiosk').run(['$templateCache', function ($templateCache) {\n"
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
