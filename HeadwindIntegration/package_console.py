"""Refresh the Apple devices web assets in an already integrated Headwind WAR."""

import argparse
from datetime import datetime
from pathlib import Path
from zipfile import ZipFile

from console_assets import SCRIPT, STYLES, TEMPLATE, bundle_controller, normalize_content_template, version_index


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    if args.source.resolve() == args.output.resolve():
        parser.error("Use separate files for the input and output WAR.")

    web = Path(__file__).resolve().parent / "overlay/server/src/main/webapp"
    template = (web / TEMPLATE).read_bytes()
    script = bundle_controller((web / SCRIPT).read_bytes(), template)
    styles = (web / STYLES).read_bytes()
    content_template = "app/components/main/view/content.html"

    with ZipFile(args.source) as source:
        assets = {
            SCRIPT: script,
            STYLES: styles,
            TEMPLATE: template,
            "index.html": version_index(source.read("index.html").decode(), script, styles).encode(),
            content_template: normalize_content_template(source.read(content_template).decode()).encode(),
        }
        if missing := assets.keys() - set(source.namelist()):
            parser.error(f"Run the Apple devices integration before building the source WAR. Missing {', '.join(sorted(missing))}")

        # Tomcat uses timestamp and length to decide if a browser can reuse the old page.
        timestamp = datetime.now().timetuple()[:6]
        with ZipFile(args.output, "w") as output:
            for info in source.infolist():
                if info.filename in assets:
                    info.date_time = timestamp
                    output.writestr(info, assets[info.filename])
                else:
                    output.writestr(info, source.read(info))

    with ZipFile(args.output) as output:
        if damaged := output.testzip():
            raise RuntimeError(f"Invalid WAR entry: {damaged}")


if __name__ == "__main__":
    main()
