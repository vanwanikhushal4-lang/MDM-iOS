#!/usr/bin/env python3
"""Install the Apple MDM console module into the supplied Headwind checkout."""
from pathlib import Path
import argparse
import hashlib
import json
import re

from console_assets import SCRIPT, STYLES, TEMPLATE, bundle_controller, normalize_content_template, version_index

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("headwind", type=Path)
args = parser.parse_args()
root = args.headwind.resolve()
overlay = Path(__file__).resolve().parent / "overlay"
java = "server/src/main/java/com/hmdm"
web = "server/src/main/webapp"
common = "common/src/main/java/com/hmdm"
manifest = root / ".apple-mdm-overlay.json"
installed = json.loads(manifest.read_text()) if manifest.exists() else {}
if not isinstance(installed, dict):
    raise SystemExit(f"Invalid integration manifest: {manifest}")

# Allow upgrades from the first installer, which did not record file checksums.
legacy = {
    "AppleMdmResource.java": "ffe0578b1ca2e4efd7906d8618281be9e28b24a55f69a4d21ade5e93b383cd1c",
    "apple-mdm.css": "e3fea684dcd7671cd0930422a5926f5879b1684adf2fa180a0e27597e85dbcff",
    "apple-mdm.html": "fb50c949f206c258a035b2450af572573d748905dba315812d0b6cf910c8010d",
    "apple-mdm.js": "68cd4cf5646575d8ea048870f84193bfd4d780511624dccf7035f4733bdb18a3",
}

edits = [
    (java + "/guice/module/PrivateRestModule.java",
     "        this.bind(DeviceResource.class);",
     "        this.bind(AppleMdmResource.class);\n        this.bind(DeviceResource.class);"),
    (web + "/index.html",
     "    <script src='app/components/main/controller/devices.controller.js",
     "    <link rel='stylesheet' href='app/components/apple-mdm/apple-mdm.css'>\n"
     "    <script src='app/components/apple-mdm/apple-mdm.js'></script>\n"
     "    <script src='app/components/main/controller/devices.controller.js"),
    (web + "/app/app.js",
     "            .state('removedDevices', {",
     """            .state('appleMdm', {
                url: '/apple-devices?device&tab',
                templateUrl: 'app/components/main/view/content.html',
                controller: 'TabController',
                resolve: { openTab: function () { return "APPLE_MDM"; } }
            })
            .state('removedDevices', {"""),
    (web + "/app/components/main/controller/tabs.controller.js",
     "            DEVICES: 'main',",
     "            APPLE_MDM: 'appleMdm',\n            DEVICES: 'main',"),
    (web + "/app/components/main/view/content.html",
     """            <ng-include src="'app/components/main/view/removedDevices.html'" """.rstrip(),
     """            <ng-include src="'app/components/apple-mdm/apple-mdm.html'"
                        ng-if="activeTab === 'APPLE_MDM'"></ng-include>

            <ng-include src="'app/components/main/view/removedDevices.html'" """.rstrip()),
    (common + "/persistence/domain/DeviceSearchRequest.java",
     "    public DeviceSearchRequest() {",
     """    private String platform;

    public String getPlatform() {
        return platform;
    }

    public void setPlatform(String platform) {
        this.platform = platform;
    }

    public DeviceSearchRequest() {"""),
    (java + "/rest/json/view/devicelist/DeviceListView.java",
     "    public Map<Integer, ConfigurationView> getConfigurations() {",
     """    private java.util.List<com.fasterxml.jackson.databind.JsonNode> appleDevices;
    private Boolean appleFleetUnavailable;

    public java.util.List<com.fasterxml.jackson.databind.JsonNode> getAppleDevices() {
        return appleDevices;
    }

    public Boolean getAppleFleetUnavailable() {
        return appleFleetUnavailable;
    }

    public void includeAppleDevices(java.util.List<com.fasterxml.jackson.databind.JsonNode> items, long count) {
        appleDevices = items;
        appleFleetUnavailable = items == null ? true : null;
        devices.setTotalItemsCount(devices.getTotalItemsCount() + count);
    }

    public Map<Integer, ConfigurationView> getConfigurations() {"""),
    (java + "/rest/resource/DeviceResource.java",
     "    private GroupDAO groupDAO;",
     """    private GroupDAO groupDAO;
    @Inject
    private AppleMdmResource appleMdm;"""),
    (java + "/rest/resource/DeviceResource.java",
     "        PaginatedData<Device> devices = this.deviceDAO.getAllDevices(request);",
     """        boolean appleOnly = "ios".equals(request.getPlatform());
        PaginatedData<Device> devices = appleOnly
                ? new PaginatedData<>(java.util.Collections.emptyList(), 0)
                : this.deviceDAO.getAllDevices(request);"""),
    (java + "/rest/resource/DeviceResource.java",
     "        DeviceListView view = new DeviceListView(configIdToConfigurationsMap.values(), devicesPage);",
     """        DeviceListView view = new DeviceListView(configIdToConfigurationsMap.values(), devicesPage);
        if (appleOnly || "all".equals(request.getPlatform())) {
            List<com.fasterxml.jackson.databind.JsonNode> apple = appleMdm.enrolledDevices(request);
            if (apple == null) {
                if (appleOnly) view.includeAppleDevices(null, 0);
            } else {
                long offset = (long) Math.max(0, request.getPageNum() - 1) * request.getPageSize();
                int start = (int) Math.min(apple.size(), Math.max(0, offset - devices.getTotalItemsCount()));
                int space = Math.max(0, request.getPageSize() - devices.getItems().size());
                int end = (int) Math.min(apple.size(), (long) start + space);
                view.includeAppleDevices(apple.subList(start, end), apple.size());
            }
        }"""),
    (web + "/app/components/main/controller/devices.controller.js",
     """            var request = {
                value: $scope.searchParams.searchValue,
                groupId: $scope.selection.groupId,
                configurationId: $scope.selection.configurationId,""",
     """            var request = {
                platform: $scope.canViewAppleDevices ? $scope.devicePlatform : 'android',
                value: $scope.searchParams.searchValue,
                groupId: $scope.devicePlatform === 'ios' ? -1 : $scope.selection.groupId,
                configurationId: $scope.devicePlatform === 'ios' ? -1 : $scope.selection.configurationId,"""),
    (web + "/app/components/main/controller/devices.controller.js",
     """            if ($scope.additionalParams.enabled) {
                if ($scope.additionalParams.dateFrom && $scope.additionalParams.dateTo) {""",
     """            if ($scope.devicePlatform !== 'ios' && $scope.additionalParams.enabled) {
                if ($scope.additionalParams.dateFrom && $scope.additionalParams.dateTo) {"""),
    (web + "/app/components/main/controller/devices.controller.js",
     """            if ($scope.additionalParams.enabled) {
                request["enrollmentDateFrom"]""",
     """            if ($scope.devicePlatform !== 'ios' && $scope.additionalParams.enabled) {
                request["enrollmentDateFrom"]"""),
    (web + "/app/components/main/controller/devices.controller.js",
     """        $scope.showSpinner = false;
        var searchIsRunning = false;""",
     """        $scope.devicePlatform = 'all';
        $scope.canViewAppleDevices = authService.hasPermission('edit_devices') &&
            (user.allDevicesAvailable || user.superAdmin);
        $scope.showSpinner = false;
        var searchIsRunning = false;"""),
    (web + "/app/components/main/controller/devices.controller.js",
     """                    $scope.devices = response.data.devices.items;
                    for (var i = 0; i < $scope.devices.length; i++) {""",
     """                    $scope.appleDevices = response.data.appleDevices || [];
                    $scope.appleFleetUnavailable = response.data.appleFleetUnavailable === true;
                    $scope.devices = response.data.devices.items;
                    for (var i = 0; i < $scope.devices.length; i++) {"""),
    (web + "/app/components/main/view/devices.html",
     '    <div class="page-card filter-card">',
     '    <div class="page-card filter-card" ng-show="devicePlatform !== \'ios\'">'),
    (web + "/app/components/main/view/devices.html",
     """                <button type='button' class='btn btn-primary' ng-click='initSearch()' localized>button.search</button>""",
     """                <button type='button' class='btn btn-primary' ng-click='initSearch()' localized>button.search</button>
                <select class="form-control fleet-platform" aria-label="Platform" ng-if="canViewAppleDevices"
                        ng-model="$parent.devicePlatform" ng-change="initSearch()" ng-disabled="showSpinner">
                    <option value="all">All platforms</option>
                    <option value="android">Android</option>
                    <option value="ios">iOS / iPadOS</option>
                </select>"""),
    (web + "/app/components/main/view/devices.html",
     """                <table ng-if='devices && devices.length > 0' class='table devices-table'>""",
     """                <table ng-if='devices.length || appleDevices.length' class='table devices-table'>"""),
    (web + "/app/components/main/view/devices.html",
     """                    </tbody>
                </table>
            </div>

            <div ng-if='!devices' class='center loading-state' localized>success.loading.devices</div>
            <div ng-if='devices && devices.length === 0' class='center empty-state' localized>notfound.devices</div>""",
     """                    <tr ng-repeat="appleDevice in appleDevices track by appleDevice.id" class="apple-fleet-row"
                        apple-fleet-row></tr>
                    </tbody>
                </table>
            </div>

            <div ng-if='!devices' class='center loading-state' localized>success.loading.devices</div>
            <div ng-if="appleFleetUnavailable" class="center empty-state" role="status">Apple devices are unavailable.</div>
            <div ng-if='devices && !devices.length && !appleDevices.length && !appleFleetUnavailable'
                 class='center empty-state' localized>notfound.devices</div>"""),
]
sidebar = root / web / "app/components/sidebar/sidebar.html"
sidebar_text = sidebar.read_text()
# Keep the Apple fleet beside the existing Android device links.
anchor = "       ng-click=\"openTab('DEVICES')\">"
start = sidebar_text.index("</a>", sidebar_text.index(anchor)) + len("</a>")
nav = """

    <a class="sidebar-item" ng-if="hasPermission('edit_devices') && (currentUser.allDevicesAvailable || currentUser.superAdmin)"
       ng-class="{'active': activeTab === 'APPLE_MDM'}" ui-sref="appleMdm">
      <span class="glyphicon glyphicon-phone"></span>
      <span>Apple devices</span>
    </a>"""
replacements = {sidebar: sidebar_text if nav in sidebar_text else sidebar_text[:start] + nav + sidebar_text[start:]}
for relative, before, after in edits:
    path = root / relative
    text = replacements.get(path, path.read_text())
    if after in text:
        continue
    if relative == web + "/app/app.js":
        for previous_url in ("/apple-devices?device", "/apple-devices"):
            previous = after.replace("url: '/apple-devices?device&tab',", f"url: '{previous_url}',")
            if previous in text:
                replacements[path] = text.replace(previous, after, 1)
                break
        if path in replacements:
            continue
    if relative in (web + "/index.html", web + "/app/components/main/view/content.html"):
        unversioned = re.sub(r"(app/components/apple-mdm/apple-mdm\.(?:js|css|html))\?v=[a-f0-9]+", r"\1", text)
        if after in unversioned:
            replacements[path] = unversioned
            continue
    if text.count(before) != 1:
        raise SystemExit(f"Cannot locate the integration point in {relative}: {before.splitlines()[0].strip()}")
    replacements[path] = text.replace(before, after, 1)

module = {}
checksums = {}
for path in overlay.rglob("*"):
    if not path.is_file():
        continue
    relative = path.relative_to(overlay)
    target = root / relative
    content = path.read_bytes()
    if relative.as_posix() == f"{web}/{SCRIPT}":
        content = bundle_controller(content, (overlay / web / TEMPLATE).read_bytes())
    checksum = hashlib.sha256(content).hexdigest()
    if target.exists():
        current = hashlib.sha256(target.read_bytes()).hexdigest()
        if current not in (checksum, installed.get(relative.as_posix()), legacy.get(path.name)):
            raise SystemExit(f"Module file has local changes: {target}")
    module[target] = content
    checksums[relative.as_posix()] = checksum

index = root / web / "index.html"
replacements[index] = version_index(
    replacements.get(index, index.read_text()), module[root / web / SCRIPT], module[root / web / STYLES]
)
content = root / web / "app/components/main/view/content.html"
replacements[content] = normalize_content_template(replacements.get(content, content.read_text()))

for path, text in replacements.items():
    path.write_text(text)
for target, content in module.items():
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_bytes(content)
manifest.write_text(json.dumps(checksums, indent=2, sort_keys=True) + "\n")
print(f"Apple MDM console integration installed in {root}")
