(function () {
    'use strict';

    angular.module('headwind-kiosk').directive('appleFleetRow', function () {
        return { templateUrl: 'app/components/apple-mdm/apple-fleet-row.html' };
    }).directive('appleAppIcon', function () {
        return {
            scope: { app: '<appleAppIcon', url: '<appleIconUrl' },
            template: '<span>{{ initial }}</span><img ng-if="url" ng-src="{{ url }}" alt="" loading="lazy" referrerpolicy="no-referrer">',
            link: function (scope, element) {
                var icon = element[0];
                element.addClass('apple-app-icon');
                element.attr('aria-hidden', 'true');
                scope.$watch('app', function (app) {
                    var name = app && (app.name || app.status && app.status.name || app.bundleID || app.id);
                    scope.initial = (Array.from((name || '').trim())[0] || 'A').toUpperCase();
                });
                scope.$watch('url', function () { element.removeClass('has-artwork'); });
                var artworkLoaded = function (event) {
                    if (event.target.tagName === 'IMG') element.addClass('has-artwork');
                };
                icon.addEventListener('load', artworkLoaded, true);
                scope.$on('$destroy', function () { icon.removeEventListener('load', artworkLoaded, true); });
            }
        };
    }).controller('AppleMdmController', function ($scope, $http, $location, $timeout, $document, $injector) {
        var vm = this;
        var bundledIcons = $injector.has('appleBundledAppIcons') ? $injector.get('appleBundledAppIcons') : {};
        var base = 'rest/private/apple-mdm/';
        var selection = 0;
        var closed = false;
        var fleetPollTimer;
        var permissionPollTimer;
        vm.consoleReady = true;
        vm.tab = 'overview';
        vm.devices = [];
        vm.permissionAlerts = [];
        vm.form = {};
        vm.commandGroup = 'Device';
        vm.activityFilter = 'all';
        vm.tabNames = {
            overview: 'Overview', lockdown: 'Lockdown Mode', 'work-apps': 'Work apps', commands: 'Actions',
            activity: 'Activity', device: 'Device controls', 'work-data': 'Work data',
            assignments: 'Assignments', messages: 'Messages', updates: 'Software updates', 'work-mail': 'Work Mail'
        };
        vm.deviceGroups = [
            { id: 'active', phases: ['enrolled', 'paired'], label: 'Enrolled devices', agentLabel: 'Paired devices' },
            { id: 'pending', phases: ['pending'], label: 'Pending enrollment', agentLabel: 'Pending pairing' },
            { id: 'retired', phases: ['retired'], label: 'Retired devices' }
        ];
        vm.workAppPresets = [
            { name: 'Chrome', bundleID: 'com.google.chrome.ios', storeID: 535886823, userLicensed: true },
            { name: 'Outlook', bundleID: 'com.microsoft.Office.Outlook', storeID: 951937596, userLicensed: true }
        ];

        var yesNoChoices = [{ value: true, label: 'Yes' }, { value: false, label: 'No' }];
        function text(name, label, optional) { return { name: name, label: label, optional: optional }; }
        function flag(name, label, supervised) {
            return { name: name, label: label, type: 'choice', choices: yesNoChoices, optional: true, supervised: supervised };
        }
        function action(value, label, options) {
            return angular.extend({ value: value, label: label, fields: [] }, options);
        }
        var bundle = text('bundleID', 'App bundle ID');
        var updateModes = [
            { value: 'StoreSettings', label: 'Follow App Store settings' },
            { value: 'AlwaysOn', label: 'Always allow' },
            { value: 'AlwaysOff', label: 'Never allow' }
        ];
        vm.actions = [
            action('inventory', 'Query device inventory'),
            action('security', 'Query passcode and security'),
            action('apps', 'Query managed apps'),
            action('profiles', 'Query installed profiles'),
            action('certificates', 'Query managed certificates'),
            action('effectiveRestrictions', 'Query effective restrictions'),
            action('lock', 'Lock device'),
            action('restart', 'Restart device', { supervised: true }),
            action('shutdown', 'Shut down device', { supervised: true }),
            action('lostMode', 'Enable Managed Lost Mode', { supervised: true, fields: [text('message', 'Lock screen message'), text('phone', 'Contact phone', true)] }),
            action('endLostMode', 'End Managed Lost Mode', { supervised: true }),
            action('lostLocation', 'Get Lost Mode location', { supervised: true }),
            action('lostSound', 'Play Lost Mode sound', { supervised: true }),
            action('kiosk', 'Enable Single App Mode', { supervised: true, fields: [bundle] }),
            action('exitKiosk', 'Exit Single App Mode', { supervised: true }),
            action('homeScreenLayout', 'Apply Home Screen layout', { supervised: true, fields: [
                { name: 'dock', label: 'Dock app bundle IDs (optional, up to four, one per line)', type: 'lines', optional: true },
                text('folderName', 'Work folder name (optional)', true)
            ] }),
            action('removeHomeScreenLayout', 'Remove Home Screen layout', { supervised: true }),
            action('appAccess', 'Set app access (iOS 27+)', { supervised: true, appSettings: true, fields: [
                { name: 'allowedApps', label: 'Allowed app bundle IDs, one per line', type: 'lines', optional: true },
                { name: 'blockedApps', label: 'Blocked app bundle IDs, one per line', type: 'lines', optional: true }
            ] }),
            action('removeAppAccess', 'Remove app access policy (iOS 27+)', { supervised: true, appSettings: true }),
            action('installApp', 'Install or update managed app', { fields: [
                { name: 'storeID', label: 'App Store link or ID', type: 'appStore', optional: true },
                text('manifestURL', 'Enterprise manifest URL', true),
                flag('deviceLicensed', 'Use assigned Apps and Books license')
            ] }),
            action('installLicensedApp', 'Assign license and install app', { appLicensing: true, fields: [
                { name: 'storeID', label: 'App Store link or ID', type: 'appStore' }
            ] }),
            action('setDeclarativeApp', 'Require a managed app', { declarativeApp: true, fields: [
                bundle, text('manifestURL', 'Enterprise manifest URL', true), flag('licenseAssigned', 'Apps and Books license assigned'),
                { name: 'externalVersionID', label: 'App Store external version ID', type: 'number', optional: true, requiresIOS26: true },
                { name: 'automaticUpdates', label: 'Automatic updates', type: 'choice', choices: updateModes, optional: true, requiresIOS26: true },
                { name: 'cellularDownloads', label: 'Cellular downloads', type: 'choice', choices: updateModes, optional: true,
                    supervised: true, requiresIOS26: true }
            ] }),
            action('removeDeclarativeApp', 'Withdraw and uninstall required app', { declarativeApp: true, danger: true, fields: [
                bundle, text('confirm', 'Type the app bundle ID to confirm')
            ] }),
            action('installAgent', 'Install or reconnect Velox agent', {
                deviceConfirmation: 'If Velox is already connected, this replaces its current session.',
                fields: [
                    { name: 'storeID', label: 'App Store link or ID', type: 'appStore', optional: true },
                    text('manifestURL', 'Enterprise manifest URL', true),
                    flag('deviceLicensed', 'Use assigned Apps and Books license')
                ]
            }),
            action('removeApp', 'Remove managed app', { fields: [bundle] }),
            action('configureApp', 'Send managed app configuration', { fields: [
                bundle, { name: 'configuration', label: 'Configuration JSON', type: 'json' }
            ] }),
            action('setupCompanyMail', 'Set up company email', {
                companyMail: true, profileReceipt: true,
                fields: [{ name: 'email', label: 'Microsoft 365 work email', type: 'email' }]
            }),
            action('passcode', 'Set passcode policy', { fields: [
                { name: 'minLength', label: 'Minimum length', type: 'number', optional: true },
                flag('alphanumeric', 'Require letters and numbers'), flag('allowSimple', 'Allow simple passcodes'),
                { name: 'maxInactivity', label: 'Maximum minutes before auto-lock', type: 'number', optional: true }
            ] }),
            action('restrictions', 'Set restrictions', { fields: [
                flag('camera', 'Allow camera', true), flag('screenshots', 'Allow screen capture'),
                flag('appStore', 'Allow App Store installation', true), flag('appRemoval', 'Allow app removal', true),
                flag('factoryReset', 'Allow factory reset', true), flag('accountChanges', 'Allow account changes', true),
                flag('bluetoothChanges', 'Allow Bluetooth settings changes', true),
                flag('airDrop', 'Allow AirDrop', true),
                flag('airPrint', 'Allow AirPrint', true),
                flag('forceWiFi', 'Keep Wi-Fi enabled', true),
                flag('hotspotChanges', 'Allow Personal Hotspot changes', true),
                flag('nfc', 'Allow NFC', true),
                flag('esimChanges', 'Allow eSIM changes', true),
                flag('cellularPlanChanges', 'Allow cellular plan changes', true),
                flag('hostPairing', 'Allow pairing with computers', true),
                flag('passcodeChanges', 'Allow changing the passcode', true),
                flag('managedToPersonal', 'Allow work documents in personal apps'),
                flag('personalToManaged', 'Allow personal documents in work apps'),
                flag('managedPasteboard', 'Apply managed pasteboard restrictions'),
                { name: 'allowedApps', label: 'Allowed app bundle IDs (JSON array)', type: 'json', optional: true, supervised: true, legacyAppAccess: true },
                { name: 'blockedApps', label: 'Blocked app bundle IDs (JSON array)', type: 'json', optional: true, supervised: true, legacyAppAccess: true }
            ] }),
            action('installProfile', 'Install a configuration profile', { fields: [
                { name: 'profile', label: 'XML from the .mobileconfig file', type: 'textarea' }
            ] }),
            action('removeProfile', 'Remove a configuration profile', { fields: [text('identifier', 'Profile identifier')] }),
            action('clearPasscode', 'Clear passcode', {
                danger: true, deviceConfirmation: 'Removes the device passcode.'
            }),
            action('unenroll', 'Remove enrollment and managed data', {
                danger: true, deviceConfirmation: 'Removes Velox management and may remove managed apps, data, and settings.'
            }),
            action('erase', 'Erase device', {
                danger: true, deviceConfirmation: 'Permanently erases all data and settings on this device.'
            }),
            action('revoke', 'Revoke server access', {
                danger: true, deviceConfirmation: 'Ends this device’s connection to Velox on the server.'
            })
        ];
        var userActions = ['inventory', 'security', 'apps', 'profiles', 'certificates', 'installApp', 'installAgent', 'removeApp',
            'setDeclarativeApp', 'removeDeclarativeApp',
            'configureApp', 'restrictions', 'installProfile', 'removeProfile', 'setupCompanyMail', 'unenroll', 'revoke'];
        var userRestrictions = ['managedToPersonal', 'personalToManaged', 'managedPasteboard'];
        var simulatorActions = [
            { value: 'blockMaps', label: 'Block Apple Maps', fields: [] },
            { value: 'allowMaps', label: 'Allow Apple Maps', fields: [] },
            { value: 'installTeamInbox', label: 'Install Team Inbox', fields: [],
                payload: { action: 'installApp', manifestURL: 'https://demo.invalid/team.plist' } },
            { value: 'removeTeamInbox', label: 'Remove Team Inbox', fields: [],
                payload: { action: 'removeApp', bundleID: 'com.velox.simdemo.team' } }
        ].concat(vm.actions.filter(function (item) {
            return ['inventory', 'apps', 'effectiveRestrictions', 'restrictions'].indexOf(item.value) !== -1;
        }));
        var commandGroups = {
            Device: ['lock', 'restart', 'shutdown', 'lostMode', 'endLostMode', 'lostLocation', 'lostSound'],
            Apps: ['installApp', 'installLicensedApp', 'setDeclarativeApp', 'removeDeclarativeApp', 'installAgent', 'removeApp',
                'configureApp', 'blockMaps', 'allowMaps', 'installTeamInbox', 'removeTeamInbox'],
            Policies: ['passcode', 'restrictions', 'kiosk', 'exitKiosk', 'homeScreenLayout', 'removeHomeScreenLayout',
                'appAccess', 'removeAppAccess', 'setupCompanyMail', 'installProfile', 'removeProfile'],
            Reports: ['inventory', 'security', 'apps', 'profiles', 'certificates', 'effectiveRestrictions'],
            'Reset and removal': ['clearPasscode', 'unenroll', 'erase', 'revoke']
        };
        var groupByAction = Object.create(null);
        Object.keys(commandGroups).forEach(function (group) {
            commandGroups[group].forEach(function (id) { groupByAction[id] = group; });
        });
        var commandLabels = {
            workAppsPolicy: 'Apply work-app access policy', agentWorkAccess: 'Change work access in Velox',
            fleetPolicy: 'Apply iPhone fleet policy', declarative: 'Sync device policies', deviceAppAccess: 'Change app access',
            simulatorAppAccess: 'Change app access', simulatorResult: 'Simulator result',
            workDataPolicy: 'Update work data policy', location: 'Request device location'
        };
        vm.actions.concat(simulatorActions).forEach(function (item) { commandLabels[item.value] = item.label; });
        var pendingCommandStates = ['licensing', 'queued', 'sent', 'deferred'];
        var appStatusLabels = {
            ManagedButUninstalled: 'Removed', Failed: 'Installation failed', UserRejected: 'Installation declined',
            Prompting: 'Approval needed on device', PromptingForUpdate: 'Approve update on device',
            NeedsRedemption: 'License needed', Unknown: 'Awaiting app report'
        };
        var simulatorActionIDs = simulatorActions.map(function (item) { return item.value; });
        var simulatorRestrictionFields = ['managedToPersonal', 'personalToManaged'];

        function api(method, path, data) {
            return $http({ method: method, url: base + path, data: data, headers: { 'X-Apple-MDM-Admin': '1' } })
                .then(function (response) { return response.data; });
        }

        function failure(response) {
            vm.error = (response.data && response.data.error) || response.message || 'Apple management is unavailable.';
        }

        function run(work) {
            if (vm.busy) return;
            vm.busy = true;
            vm.error = null;
            vm.notice = null;
            return work().catch(failure).finally(function () { vm.busy = false; });
        }

        function devicePath() { return 'devices/' + vm.device.deviceID; }

        vm.appIcon = function (app) {
            var id = app && (app.bundleID || app.id);
            if (!id) return null;
            var key = id.toLowerCase();
            return bundledIcons[key] || vm.device.appIcons && vm.device.appIcons[key] || null;
        };

        function workEnrollment(device) {
            return device && (device.enrollmentType === 'user' || device.enrollmentType === 'account-device');
        }
        vm.isWorkEnrollment = function () { return workEnrollment(vm.device); };

        function presetFor(bundleID) {
            return vm.workAppPresets.find(function (preset) {
                return preset.bundleID.toLowerCase() === bundleID.toLowerCase();
            });
        }

        function show(id, replaceDraft) {
            var request = ++selection;
            return api('GET', 'devices/' + id).then(function (device) {
                if (closed || request !== selection) return;
                var previousMail = vm.device && vm.device.workMail;
                if (!vm.device || vm.device.deviceID !== id || replaceDraft) {
                    vm.workAppSelection = Object.create(null);
                    var assigned = device.assignedWorkApps || [];
                    (assigned.length ? assigned : device.workApps && device.workApps.apps || []).forEach(function (app) {
                        vm.workAppSelection[app.id] = true;
                    });
                    vm.workAppDraft = {};
                    vm.workAppExtras = [];
                    vm.workAppSearch = '';
                    vm.editWorkApps = !assigned.length;
                }
                vm.device = device;
                vm.appRows = appRows(device);
                var byBundle = new Map(vm.appRows.map(function (app) { return [app.bundleID, app]; }));
                vm.installedWorkApps = (device.installedWorkApps || []).map(function (install) {
                    var row = byBundle.get(install.bundleID) || { bundleID: install.bundleID, name: install.bundleID };
                    return angular.extend({}, row, { name: install.name || row.name });
                }).sort(function (a, b) { return a.name.localeCompare(b.name); });
                (device.commands || []).forEach(function (command) {
                    var parts = command.action.split(':');
                    var id = command.response && command.response.app && command.response.app.bundleID ||
                        (['manageApp', 'updateApp', 'catalog'].includes(parts[0]) ? parts[1] : null);
                    command.namedApp = id && (byBundle.get(id) || { bundleID: id, name: id.split('.').pop() });
                });
                vm.workAppOptions = workAppOptions(device);
                if (replaceDraft || (device.workMail && (!previousMail || previousMail.revision !== device.workMail.revision))) {
                    vm.workMailDraft = {
                        account: device.workMail && device.workMail.account || '',
                        pinRequired: device.workMail && device.workMail.revision ? device.workMail.pinRequired : true
                    };
                    vm.confirmWorkMailRevocation = false;
                }
                if (replaceDraft) {
                    vm.workDataDraft = {
                        blockWorkSharing: device.workData ? device.workData.blockWorkSharing : true,
                        allowPersonalSharing: !device.workData || device.workData.allowPersonalSharing
                    };
                    vm.workRemoval = false;
                    vm.appSettingsDraft = null;
                    vm.assignment = {
                        catalog: (device.catalog || []).map(function (app) {
                            var copy = angular.copy(app);
                            delete copy.state;
                            return copy;
                        }),
                        resources: angular.copy(device.resources || []),
                        allowLocationShare: device.canShareLocation === true || device.locationSharingEnabled === true,
                        support: angular.copy(device.support || { title: '', url: '' })
                    };
                    vm.update = {
                        version: device.softwareUpdate && device.softwareUpdate.TargetOSVersion,
                        deadline: device.softwareUpdate && device.softwareUpdate.TargetLocalDateTime,
                        build: device.softwareUpdate && device.softwareUpdate.TargetBuildVersion
                    };
                    vm.form = {};
                    vm.action = null;
                    vm.actionReceipt = null;
                    vm.commandGroup = vm.availableCommandGroups()[0];
                    vm.activityFilter = 'all';
                    vm.reauth = null;
                    vm.message = {};
                    vm.appDraft = {};
                    vm.resourceDraft = {};
                    vm.expandedApp = null;
                    vm.appBundleDraft = '';
                    vm.appRemoval = null;
                }
            });
        }

        function refresh() {
            return api('GET', 'devices').then(function (items) {
                vm.devices = items;
                vm.permissionAlerts = items.filter(function (item) { return item.workFocusPermissionLostAt; });
            });
        }

        function pollPermissionAlerts() {
            if (closed) return;
            permissionPollTimer = $timeout(function () {
                if (closed) return;
                if (vm.busy || $document[0].hidden) return pollPermissionAlerts();
                return refresh().catch(angular.noop).finally(pollPermissionAlerts);
            }, 4000);
        }

        vm.screenTimeAccessLost = function () {
            if (!vm.device) return false;
            var row = vm.devices.find(function (item) { return item.id === vm.device.deviceID; });
            return Boolean(row ? row.workFocusPermissionLostAt :
                vm.device.workFocusDemo && vm.device.workFocusDemo.permissionLostAt);
        };

        vm.visibleDevices = function (group) {
            var query = (vm.deviceSearch || '').trim().toLowerCase();
            return vm.devices.filter(function (device) {
                return (!group || group.phases.indexOf(device.phase) !== -1) &&
                    (!query || [device.label, device.model, device.osVersion].join(' ').toLowerCase().includes(query));
            });
        };
        vm.hasDeviceSearch = function () {
            return Boolean((vm.deviceSearch || '').trim());
        };
        vm.isDeviceGroupOpen = function (group) {
            return group.id === 'active' || vm.hasDeviceSearch() ||
                vm.device && group.phases.indexOf(vm.device.enrollment) !== -1;
        };
        vm.enrollmentLabel = function (phase) {
            return { enrolled: 'Enrolled', paired: 'Paired', pending: 'Awaiting enrollment', retired: 'Retired' }[phase] || phase;
        };
        vm.latestCheckIn = function () {
            var mdm = vm.device.lastCheckIn;
            var agent = vm.device.lastAgent;
            if (!mdm) return agent;
            return agent && Date.parse(agent) > Date.parse(mdm) ? agent : mdm;
        };
        vm.recentCheckIn = function () {
            return Date.now() - Date.parse(vm.latestCheckIn()) < 15 * 60000;
        };

        vm.refresh = function () {
            run(function () {
                return refresh().then(function () {
                    if (vm.device) return show(vm.device.deviceID, false);
                });
            });
        };
        vm.select = function (row) {
            if (vm.busy) return;
            run(function () {
                return show(row.id, true).then(function () { vm.selectTab('overview'); });
            });
        };
        vm.invite = function () {
            run(function () {
                return api('POST', 'invites', { label: vm.label }).then(function (invitation) {
                    vm.invitation = invitation;
                    vm.label = '';
                    return refresh().then(function () { return show(invitation.id, true); })
                        .then(function () { vm.selectTab('overview'); });
                });
            });
        };
        vm.reauthorizeBYOD = function () {
            run(function () {
                return api('POST', devicePath() + '/reauthorize', {}).then(function (invitation) {
                    vm.reauth = invitation;
                });
            });
        };
        vm.copy = function (value, name) {
            if (navigator.clipboard && navigator.clipboard.writeText) {
                navigator.clipboard.writeText(value).then(function () {
                    $scope.$evalAsync(function () { vm.notice = name + ' copied.'; });
                }, function () {
                    $scope.$evalAsync(function () { vm.notice = 'Select the ' + name.toLowerCase() + ' to copy it.'; });
                });
            }
        };
        vm.supportsAppSettings = function () {
            return Number(String(vm.device && vm.device.osVersion || '').split('.')[0]) >= 27;
        };
        vm.isSimulator = function () {
            return vm.device && (vm.device.simulator === true ||
                /^(iPhone|iPad) Simulator$/.test(vm.device.model ||
                    (vm.device.inventory && vm.device.inventory.ModelName) || ''));
        };
        vm.primaryTabs = function () {
            return vm.agentOnly ? ['overview', 'commands', 'activity'] :
                ['overview', 'work-apps', 'commands', 'activity'];
        };
        vm.moreTabs = function () {
            var tabs = ['assignments', 'messages'];
            if (vm.device && vm.device.workMail) tabs.unshift('work-mail');
            if (!vm.agentOnly) tabs.unshift('lockdown');
            if (vm.isWorkEnrollment()) tabs.unshift('work-data');
            else if (!vm.agentOnly && !vm.isSimulator()) tabs.push('device', 'updates');
            return tabs;
        };
        vm.saveWorkMail = function (enabled) {
            var device = vm.device;
            if (!device || !device.workMail || (!enabled && !vm.confirmWorkMailRevocation)) return;
            var path = 'devices/' + device.deviceID;
            return run(function () {
                return api('PUT', path + '/work-mail', {
                    enabled: enabled, account: vm.workMailDraft.account,
                    pinRequired: vm.workMailDraft.pinRequired, revision: device.workMail.revision
                }).then(function () {
                    if (!vm.device || vm.device.deviceID !== device.deviceID) return;
                    vm.notice = enabled ? 'Work Mail settings saved.' : 'Work Mail access revoked.';
                    return show(device.deviceID, true);
                });
            });
        };
        vm.commandOptions = function () {
            return vm.isSimulator() ? simulatorActions : vm.actions.filter(function (item) {
                return (!item.appLicensing || vm.device.appLicensing) && (!item.declarativeApp || vm.device.declarativeAppsAvailable) &&
                    (!item.companyMail || vm.device.companyMailAvailable !== false);
            });
        };
        vm.available = function (item) {
            return (item.value === 'revoke' || vm.device && vm.device.enrollment === 'enrolled') &&
                (!vm.isSimulator() || simulatorActionIDs.indexOf(item.value) !== -1) &&
                (!vm.isWorkEnrollment() || userActions.indexOf(item.value) !== -1) &&
                (!item.supervised || vm.device.supervised === true) &&
                (!item.appLicensing || vm.device.appLicensing && vm.device.inventory && vm.device.inventory.SerialNumber) &&
                (!item.declarativeApp || vm.device.declarativeAppsAvailable) &&
                (!item.companyMail || vm.device.companyMailAvailable !== false) &&
                (!item.appSettings || vm.supportsAppSettings());
        };
        vm.availableCommandGroups = function () {
            var actions = vm.commandOptions();
            return Object.keys(commandGroups).filter(function (group) {
                return actions.some(function (item) { return groupByAction[item.value] === group && vm.available(item); });
            });
        };
        vm.actionsInGroup = function () {
            return vm.commandOptions().filter(function (item) {
                return groupByAction[item.value] === vm.commandGroup && vm.available(item);
            });
        };
        vm.unavailableActions = function () {
            return vm.commandOptions().filter(function (item) { return !vm.available(item); });
        };
        vm.chooseCommand = function (item) {
            if (!vm.available(item)) return;
            vm.action = item;
            vm.commandGroup = groupByAction[item.value];
            vm.changeAction();
        };
        vm.commandName = function (command) {
            var parts = command.action.split(':');
            var app = command.response && command.response.app;
            var license = command.response && command.response.license;
            var bundleID = app && app.bundleID || parts[1];
            if (license) return 'Install licensed app ' + license.storeID;
            if (bundleID) {
                var match = vm.appRows.find(function (row) { return row.bundleID === bundleID; });
                var prefix = { manageApp: 'Manage', updateApp: 'Update', catalog: 'Install' }[parts[0]];
                if (prefix) return prefix + ' ' + (match ? match.name : bundleID);
            }
            return commandLabels[command.action] || command.action.replace(/([a-z])([A-Z])/g, '$1 $2')
                .replace(/^./, function (letter) { return letter.toUpperCase(); });
        };
        vm.commandState = function (state) {
            return {
                licensing: 'Waiting for Apple license', queued: 'Queued', sent: 'Waiting for device',
                deferred: 'Device asked to retry', acknowledged: 'Device acknowledged', error: 'Failed',
                canceled: 'Cancelled', removed: 'Removed'
            }[state] || state;
        };
        vm.actionReceiptState = function () {
            if (!vm.actionReceipt) return null;
            var command = (vm.device.commands || []).find(function (entry) { return entry.id === vm.actionReceipt.id; });
            return command ? command.state : 'queued';
        };
        vm.pendingCommands = function () {
            return (vm.device.commands || []).filter(function (command) {
                return pendingCommandStates.indexOf(command.state) !== -1;
            });
        };
        vm.visibleActivity = function () {
            if (vm.activityFilter === 'pending') return vm.pendingCommands();
            var commands = vm.device.commands || [];
            return vm.activityFilter === 'failed' ? commands.filter(function (command) { return command.state === 'error'; }) : commands;
        };
        vm.visibleFields = function () {
            if (!vm.action) return [];
            if (vm.isSimulator() && vm.action.value === 'restrictions') {
                return vm.action.fields.filter(function (field) {
                    return simulatorRestrictionFields.indexOf(field.name) !== -1;
                });
            }
            if (vm.action.declarativeApp) {
                var osVersion = Number(String(vm.device.osVersion || '').split('.')[0]);
                var enterprise = Boolean(vm.form.manifestURL);
                return vm.action.fields.filter(function (field) {
                    return (!field.requiresIOS26 || osVersion >= 26) && (!field.supervised || vm.device.supervised === true) &&
                        (!vm.isWorkEnrollment() || field.name !== 'manifestURL') &&
                        (!enterprise || ['externalVersionID', 'licenseAssigned'].indexOf(field.name) === -1) &&
                        (!vm.form.externalVersionID || field.name !== 'automaticUpdates');
                });
            }
            if (!vm.isWorkEnrollment()) {
                return vm.action.fields.filter(function (field) {
                    return (!field.supervised || vm.device.supervised === true) &&
                        (!field.legacyAppAccess || !vm.supportsAppSettings()) &&
                        (field.name !== 'manifestURL' || !vm.storeSearch.selected);
                });
            }
            if (vm.action.value === 'restrictions') {
                return vm.action.fields.filter(function (field) { return userRestrictions.indexOf(field.name) !== -1; });
            }
            return vm.action.fields.filter(function (field) { return field.name !== 'manifestURL' && field.name !== 'deviceLicensed'; });
        };
        vm.changeAction = function () {
            vm.form = {};
            vm.storeSearch = {};
        };
        vm.searchAppStore = function (event) {
            if (event) event.preventDefault();
            var search = vm.storeSearch;
            var term = (search.query || '').trim();
            if (!term || search.busy) return;
            search.busy = true;
            search.error = null;
            search.apps = null;
            return api('POST', 'app-store/search', { term: term }).then(function (result) {
                search.apps = result.apps;
            }).catch(function (response) {
                search.error = response.data && response.data.error || 'Couldn’t reach the App Store. Try again or paste the app link.';
            }).finally(function () { search.busy = false; });
        };
        function focusStoreControl(id) {
            $timeout(function () {
                var element = $document[0].getElementById(id);
                if (!closed && element) element.focus();
            });
        }
        vm.chooseStoreApp = function (app) {
            vm.storeSearch.selected = app;
            vm.form.storeID = app.storeID;
            delete vm.form.manifestURL;
            vm.error = null;
            focusStoreControl('apple-change-store-app');
        };
        vm.changeStoreApp = function () {
            vm.storeSearch.selected = null;
            vm.form.storeID = null;
            focusStoreControl('apple-store-search');
        };
        function waitForCommand(deviceID, commandID, deadline, recipient) {
            if (closed) return;
            return api('GET', 'devices/' + deviceID).then(function (device) {
                if (closed) return;
                var command = device.commands.find(function (entry) { return entry.id === commandID; });
                if (command && ['acknowledged', 'error', 'canceled', 'deferred'].indexOf(command.state) !== -1) return command;
                if (Date.now() >= deadline) throw Error(recipient + ' has not replied yet. Check Command history before retrying.');
                return $timeout(function () { return waitForCommand(deviceID, commandID, deadline, recipient); }, 650);
            });
        }

        function sendToSimulator(deviceID, payload) {
            return api('POST', 'devices/' + deviceID + '/commands', payload).then(function (receipt) {
                return waitForCommand(deviceID, receipt.commandID, Date.now() + 45000, 'The Simulator');
            }).then(function (command) {
                if (!command || command.state === 'acknowledged') return command;
                var error = command.response && command.response.errors && command.response.errors[0];
                throw Error(error && (error.USEnglishDescription || error.LocalizedDescription) ||
                    'The Simulator returned ' + command.state + '.');
            });
        }

        function simulatorMapsPolicy(deviceID, blockMaps) {
            if (vm.device.simulatorApps) {
                return sendToSimulator(deviceID, { action: 'simulatorAppAccess', bundleID: 'com.apple.Maps', blocked: blockMaps })
                    .then(function (command) {
                        if (closed || !command) return;
                        return sendToSimulator(deviceID, { action: 'effectiveRestrictions' }).then(function () { return command; });
                    });
            }
            return sendToSimulator(deviceID, { action: 'effectiveRestrictions' }).then(function (command) {
                if (closed || !command) return;
                var restrictions = command.response && command.response.restrictions;
                var blocked = restrictions && restrictions.union && restrictions.union.blockedAppBundleIDs;
                if (!blocked || (blocked.values !== undefined && !Array.isArray(blocked.values))) {
                    throw Error('The Simulator did not report its current app restrictions.');
                }
                var allowedDemoApps = ['com.velox.simdemo.work', 'com.velox.simdemo.team'];
                var bundles = (blocked.values || []).filter(function (id) { return allowedDemoApps.indexOf(id) !== -1; });
                if (blockMaps) bundles.push('com.apple.Maps');
                return sendToSimulator(deviceID, { action: 'installProfile', profile:
                    '<?xml version="1.0" encoding="UTF-8"?>' +
                    '<plist version="1.0"><dict><key>PayloadType</key><string>Configuration</string>' +
                    '<key>PayloadIdentifier</key><string>com.velox.simulator.appaccess</string>' +
                    '<key>PayloadUUID</key><string>25e62ebd-dc68-42a6-a6f6-2801c30c49c8</string>' +
                    '<key>PayloadVersion</key><integer>1</integer><key>PayloadContent</key><array><dict>' +
                    '<key>PayloadType</key><string>com.apple.applicationaccess</string>' +
                    '<key>PayloadIdentifier</key><string>com.velox.simulator.appaccess.rules</string>' +
                    '<key>PayloadUUID</key><string>e2888651-e838-42d0-9d38-f9b044e95dc2</string>' +
                    '<key>PayloadVersion</key><integer>1</integer><key>blockedAppBundleIDs</key><array>' +
                    bundles.map(function (id) { return '<string>' + id + '</string>'; }).join('') +
                    '</array></dict></array></dict></plist>' });
            });
        }

        function appRows(device) {
            var rows = Object.create(null);
            function row(id) {
                if (!rows[id]) rows[id] = { bundleID: id, name: id };
                return rows[id];
            }
            (device.installedApps || []).forEach(function (item) {
                var app = row(item.bundleID);
                app.name = item.name;
                app.version = item.version;
                app.installed = true;
                // Newer iOS reports the App Store itself as store-vendable in inventory.
                app.storeManagedCandidate = !!(item.storeApp || item.deviceLicensed) && !item.unavailable && item.bundleID !== 'com.apple.AppStore';
            });
            (device.catalog || []).forEach(function (item) {
                var app = row(item.bundleID);
                app.name = item.name;
                app.assignment = item;
            });
            Object.keys(device.apps || {}).forEach(function (id) {
                var app = row(id);
                var preset = workEnrollment(device) && presetFor(id);
                if (preset && app.name === id) app.name = preset.name;
                app.managedState = device.apps[id].Status;
                if (preset && !app.assignment) app.assignment = preset;
            });
            (device.commands || []).forEach(function (command) {
                var match = /^(manageApp|updateApp):(.+)$/.exec(command.action);
                if (match && rows[match[2]] && !rows[match[2]].managementRequest) rows[match[2]].managementRequest = command;
            });
            (device.declarativeApps || []).forEach(function (assignment) {
                if (!assignment.payload && assignment.status && assignment.status.state === 'removed') return;
                var app = row(assignment.bundleID);
                var status = assignment.status || {};
                app.declarativeAssignment = assignment;
                app.name = status.name || app.name;
                app.version = status.version || app.version;
                app.declarativeManaged = assignment.configurationState === 'active' && status.state === 'managed';
                app.declarativeStatus = !assignment.payload ? 'Withdrawal pending' :
                    assignment.configurationState === 'invalid' ? 'Assignment rejected' :
                    assignment.configurationState !== 'active' ? 'Assignment pending' :
                    app.declarativeManaged ? 'Managed' : (status.state || 'Awaiting device report').replace(/-/g, ' ');
            });
            var blocked = device.simulatorBlockedApps || [];
            var blockable = device.simulatorApps || [];
            var configured = device.appAccess && device.appAccess.Allowed || {};
            (configured.DeniedApps || []).forEach(function (app) { row(app.AppIdentifier).declarativeBlock = true; });
            (device.appLaunchProfiles || []).forEach(function (policy) {
                if (rows[policy.bundleID] || policy.applied || policy.requested || policy.state !== 'acknowledged') {
                    row(policy.bundleID).launchPolicy = policy;
                }
            });
            return Object.keys(rows).map(function (id) {
                var app = rows[id];
                var policy = app.launchPolicy;
                app.blocked = blocked.indexOf(id) !== -1 || !!app.declarativeBlock || !!(policy && policy.applied);
                app.pendingAccess = policy && ['queued', 'sent', 'deferred'].indexOf(policy.state) !== -1;
                var manageable = app.installed || app.managedState === 'Managed' || app.declarativeManaged;
                app.canRestrict = (manageable && blockable.indexOf(id) !== -1) || (device.appLaunchAvailable &&
                    (manageable || app.blocked || policy && (policy.requested || app.pendingAccess)));
                app.status = app.declarativeStatus || appStatusLabels[app.managedState] || app.managedState ||
                    (app.installed ? 'Installed' : app.assignment ? 'Available' : 'Inventory unavailable');
                var request = app.managementRequest;
                app.managementQueued = request && ['queued', 'sent', 'deferred'].indexOf(request.state) !== -1;
                var response = request && request.response && request.response.app;
                var awaitingConsent = !app.managedState && response &&
                    (!device.managedAppsReportedAt || device.managedAppsReportedAt < request.response.receivedAt) &&
                    ['Prompting', 'PromptingForManagement'].indexOf(response.state) !== -1;
                app.awaitingConsent = app.managedState === 'PromptingForManagement' || awaitingConsent;
                var eligible = !device.simulator && !workEnrollment(device) && app.storeManagedCandidate && !app.declarativeAssignment;
                app.canUpdate = eligible && app.managedState === 'Managed' && !app.managementQueued;
                if (app.managementQueued) app.status = request.action.indexOf('updateApp:') === 0 ? 'Update queued' : 'Management queued';
                else if (app.awaitingConsent) app.status = 'Approve management on device';
                else if (app.managedState !== 'Managed' && (app.managedState === 'ManagementRejected' || response && response.state === 'ManagementRejected')) {
                    app.status = 'Management declined';
                } else if (app.managedState !== 'Managed' && request && (request.state === 'error' || response && response.rejection)) {
                    app.status = 'Management failed';
                }
                app.managementError = response && response.rejection;
                if (app.pendingAccess) {
                    app.accessStatus = policy.requested ? 'Block pending' : 'Removal pending';
                } else if (policy && policy.state === 'error') {
                    app.accessStatus = policy.requested ? 'Block failed' : 'Removal failed';
                } else if (policy && policy.applied) {
                    app.accessStatus = 'Velox block profile installed';
                } else if (app.declarativeBlock) {
                    app.accessStatus = {
                        active: 'Velox block active',
                        rejected: 'Velox block rejected',
                        pending: 'Velox block awaiting device'
                    }[device.appAccessState];
                } else if (app.blocked) {
                    app.accessStatus = 'Launch blocked';
                }
                return app;
            }).sort(function (a, b) {
                return Number(!!b.assignment) - Number(!!a.assignment) || a.name.localeCompare(b.name);
            });
        }
        vm.toggleApp = function (app) {
            vm.expandedApp = vm.expandedApp === app.bundleID ? null : app.bundleID;
            vm.appRemoval = null;
            vm.appSettingsDraft = null;
        };

        function refreshSimulatorApps(id) {
            var action = { action: 'apps' };
            if (!vm.device.simulatorApps) return sendToSimulator(id, action);
            return sendToSimulator(id, action).then(function () {
                if (!closed) return sendToSimulator(id, { action: 'installedApps' });
            }).then(function () {
                if (!closed) return sendToSimulator(id, { action: 'effectiveRestrictions' });
            });
        }

        function queueAppCommand(id, payload) {
            return api('POST', 'devices/' + id + '/commands', payload);
        }

        vm.workDataState = function () {
            var state = vm.device.workData && vm.device.workData.state;
            if (state === 'acknowledged') return 'Applied';
            if (state === 'error') return 'Rejected by iOS';
            if (['queued', 'sent', 'deferred'].indexOf(state) !== -1) return 'Awaiting iPhone';
            return 'Ready to set up';
        };
        vm.workRemovalPending = function () {
            var removal = (vm.device.commands || []).find(function (command) { return command.action === 'unenroll'; });
            return removal && ['queued', 'sent', 'deferred'].indexOf(removal.state) !== -1;
        };
        vm.removeWorkEnrollment = function () {
            var id = vm.device.deviceID;
            return run(function () {
                return queueAppCommand(id, { action: 'unenroll', confirm: id }).then(function () {
                    vm.workRemoval = false;
                    return show(id, false);
                });
            });
        };
        vm.saveWorkData = function () {
            var id = vm.device.deviceID;
            var draft = vm.workDataDraft;
            return run(function () {
                return queueAppCommand(id, {
                    action: 'restrictions',
                    managedToPersonal: !draft.blockWorkSharing,
                    personalToManaged: draft.allowPersonalSharing,
                    managedPasteboard: true,
                    treatAirDropAsPersonal: true
                }).then(function () { return show(id, false); });
            });
        };

        vm.setAppLaunch = function (bundleID, blocked) {
            if (!vm.device.appLaunchAvailable || !bundleID || vm.device.enrollment !== 'enrolled') return;
            var id = vm.device.deviceID;
            run(function () {
                return queueAppCommand(id, { action: 'deviceAppAccess', bundleID: bundleID, blocked: blocked }).then(function () {
                    vm.notice = blocked ? 'App launch block queued.' : 'Velox block removal queued.';
                    vm.appBundleDraft = '';
                    return show(id, false);
                });
            });
        };

        vm.selectTab = function (tab) {
            vm.tab = tab;
            vm.showMoreTabs = vm.moreTabs().indexOf(tab) !== -1;
            vm.appRemoval = null;
            vm.appSettingsDraft = null;
            if (tab === 'work-apps' || tab === 'lockdown') vm.refreshWorkApps();
        };
        function workAppOptions(device) {
            var apps = Object.create(null);
            function add(app) {
                if (app.id === 'com.velox.mdm.agent') return;
                apps[app.id] = angular.extend({}, apps[app.id], app);
            }
            (device.installedApps || []).forEach(function (app) { add({ id: app.bundleID, name: app.name }); });
            (device.catalog || []).forEach(function (app) { add({ id: app.bundleID, name: app.name, openURL: app.openURL }); });
            (device.workApps && device.workApps.apps || []).forEach(add);
            (device.assignedWorkApps || []).forEach(add);
            (vm.workAppExtras || []).forEach(add);
            return Object.keys(apps).map(function (id) { return apps[id]; }).sort(function (a, b) {
                return a.name.localeCompare(b.name);
            });
        }
        vm.refreshWorkApps = function () {
            return run(function () { return show(vm.device.deviceID, false); });
        };
        vm.workFocusLabel = function () {
            if (vm.screenTimeAccessLost()) return 'Lockdown Mode disconnected';
            var focus = vm.device.workFocus;
            if (!focus) return 'Waiting for an iPhone report';
            if (focus.state === 'permissionRequired') return 'Screen Time permission needed';
            if (focus.state === 'off') return 'Lockdown Mode off';
            if (focus.selectionConfirmed) return 'Lockdown Mode on · ' + vm.device.assignedWorkApps.length + ' work apps confirmed';
            return 'Lockdown Mode on · Work apps awaiting confirmation';
        };
        vm.setWorkFocusDemo = function (enabled) {
            var id = vm.device.deviceID;
            return run(function () {
                return queueAppCommand(id, { action: 'workFocusDemo', enabled: enabled }).then(function () { return show(id, false); });
            });
        };
        vm.checkScreenTimeAccess = function () {
            var id = vm.device.deviceID;
            return run(function () {
                return queueAppCommand(id, { action: 'workFocusCheck' }).then(function (receipt) {
                    vm.notice = receipt.outcome === 'recent' ? 'A Screen Time check was already requested.' : 'Screen Time check sent.';
                    return refresh().then(function () { return show(id, false); });
                });
            });
        };
        function pendingFleetDevice() {
            if (closed || !vm.device) return;
            if (vm.tab === 'commands' && vm.device.enrollment !== 'retired' &&
                pendingCommandStates.indexOf(vm.actionReceiptState()) !== -1) return vm.device.deviceID;
            if (vm.device.appIconsLoading && ['lockdown', 'work-apps', 'activity', 'assignments'].includes(vm.tab)) {
                return vm.device.deviceID;
            }
            if (vm.tab === 'overview' && ['paired', 'enrolled', 'pending'].indexOf(vm.device.enrollment) !== -1) {
                return vm.device.deviceID;
            }
            if (vm.tab === 'work-data' && (vm.device.enrollment === 'pending' || vm.workDataState() === 'Awaiting iPhone' ||
                vm.workRemovalPending())) {
                return vm.device.deviceID;
            }
            if (['work-apps', 'lockdown'].includes(vm.tab) && vm.device.enrollment === 'enrolled') return vm.device.deviceID;
            if (vm.tab === 'work-mail' && vm.device.workMail && vm.device.enrollment === 'enrolled') return vm.device.deviceID;
            if (vm.device.workFocusDemo && (vm.device.workFocusDemo.optedIn || vm.screenTimeAccessLost())) {
                return vm.device.deviceID;
            }
            if ((vm.tab === 'activity' || vm.tab === 'commands' && vm.isSimulator()) && vm.device.enrollment !== 'retired' &&
                (vm.pendingCommands().length || (vm.device.declarativeApps || []).some(function (app) {
                    var current = Date.now() - Date.parse(app.updated) < 5 * 60000;
                    var state = app.status && app.status.state;
                    return current && (['pending', 'withdrawing'].indexOf(app.configurationState) !== -1 ||
                        app.payload && app.configurationState === 'active' && ['managed', 'failed'].indexOf(state) === -1);
                }))) return vm.device.deviceID;
        }
        function pollFleetDevice(deviceID) {
            fleetPollTimer = $timeout(function () {
                fleetPollTimer = null;
                if (pendingFleetDevice() !== deviceID) return;
                if (vm.busy || $document[0].hidden) {
                    pollFleetDevice(deviceID);
                    return;
                }
                return show(deviceID, false).catch(angular.noop).finally(function () {
                    if (!fleetPollTimer && pendingFleetDevice() === deviceID) pollFleetDevice(deviceID);
                });
            }, (vm.tab === 'overview' && !vm.device.appIconsLoading || vm.tab === 'work-mail') ? 12000 : 3000);
        }
        function stopFleetPolling() {
            if (fleetPollTimer) $timeout.cancel(fleetPollTimer);
            fleetPollTimer = null;
        }
        $scope.$watch(pendingFleetDevice, function (deviceID) {
            stopFleetPolling();
            if (deviceID) pollFleetDevice(deviceID);
        });
        vm.addWorkApp = function () {
            var draft = vm.workAppDraft;
            var id = (draft.id || '').trim();
            if (!/^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/.test(id) || id.length >= 200 || id === 'com.velox.mdm.agent') {
                vm.error = 'Enter an app bundle ID such as com.example.app. Velox is included automatically.';
                return;
            }
            vm.error = null;
            vm.workAppExtras = vm.workAppExtras.filter(function (app) { return app.id !== id; });
            vm.workAppExtras.push({ id: id, name: draft.name.trim() });
            vm.workAppOptions = workAppOptions(vm.device);
            vm.workAppSelection[id] = true;
            vm.workAppDraft = {};
        };
        vm.workAppsAvailable = function () {
            return vm.device.enrollment === 'enrolled' && vm.device.appLaunchAvailable;
        };
        vm.selectedWorkApps = function () {
            return (vm.workAppOptions || []).filter(function (app) { return vm.workAppSelection[app.id] === true; });
        };
        vm.saveWorkAppList = function () {
            var id = vm.device.deviceID;
            return run(function () {
                return api('PUT', 'devices/' + id + '/work-apps', { apps: vm.selectedWorkApps() }).then(function () {
                    return show(id, false).then(function () {
                        if (!vm.device || vm.device.deviceID !== id) return;
                        vm.editWorkApps = false;
                        vm.notice = 'Work app list saved.';
                    });
                });
            });
        };
        vm.toggleWorkAppEditor = function () {
            if (vm.editWorkApps) {
                var assigned = vm.device.assignedWorkApps || [];
                vm.workAppSelection = Object.create(null);
                (assigned.length ? assigned : vm.device.workApps && vm.device.workApps.apps || []).forEach(function (app) {
                    vm.workAppSelection[app.id] = true;
                });
                vm.workAppDraft = {};
                vm.workAppExtras = [];
                vm.workAppOptions = workAppOptions(vm.device);
                vm.workAppSearch = '';
            }
            vm.editWorkApps = !vm.editWorkApps;
        };
        vm.publishWorkApps = function (restricted) {
            var id = vm.device.deviceID;
            var payload = { action: 'workAppsPolicy', restricted: restricted,
                apps: vm.selectedWorkApps() };
            return run(function () {
                return api('POST', 'devices/' + id + '/commands', payload).then(function () {
                    return show(id, false);
                });
            });
        };
        vm.deviceControls = [
            { name: 'Passcode policy', command: 'passcode', description: 'Require a passcode, minimum length and auto-lock.' },
            { name: 'Remote lock', command: 'lock', description: 'Lock the device immediately.' },
            { name: 'Screen capture', command: 'restrictions', description: 'Control screenshots and screen recording.' },
            { name: 'Camera and NFC', command: 'restrictions', supervised: true, description: 'Control camera use and NFC.' },
            { name: 'Connectivity settings', command: 'restrictions', supervised: true,
                description: 'Control Wi-Fi, Bluetooth settings, Personal Hotspot, cellular plan and eSIM changes.' },
            { name: 'Local sharing and pairing', command: 'restrictions', supervised: true,
                description: 'Control AirDrop, AirPrint and pairing with computers.' },
            { name: 'Home Screen layout', command: 'homeScreenLayout', supervised: true, description: 'Set the Dock and work app folders.' },
            { name: 'Single App Mode', command: 'kiosk', supervised: true, description: 'Lock the device to a designated app.' },
            { name: 'Managed Lost Mode', command: 'lostMode', supervised: true, description: 'Lock a lost device, then request its location or play a sound.' },
            { name: 'Restart', command: 'restart', supervised: true, description: 'Restart a managed iPhone or iPad.' },
            { name: 'Shutdown', command: 'shutdown', supervised: true, description: 'Power off a managed iPhone or iPad.' }
        ];
        vm.controlAvailability = function (control) {
            if (vm.isSimulator()) return 'Physical device required';
            if (control.supervised && vm.device.supervised !== true) return 'Supervision required';
            if (vm.device.enrollment !== 'enrolled') return 'Enrollment required';
            return 'Available';
        };
        vm.openDeviceControl = function (control) {
            if (vm.controlAvailability(control) !== 'Available') return;
            vm.chooseCommand(vm.actions.find(function (item) { return item.value === control.command; }));
            vm.selectTab('commands');
        };
        vm.openAppConfiguration = function (app) {
            if (vm.isSimulator() || vm.device.enrollment !== 'enrolled' || app.managedState !== 'Managed') return;
            var bundle = app.bundleID.toLowerCase();
            if (bundle === 'com.google.chrome.ios' || bundle === 'com.microsoft.office.outlook') {
                var previous = workAppSetting(app.bundleID) || {};
                vm.appSettingsDraft = {
                    bundleID: app.bundleID,
                    chrome: bundle === 'com.google.chrome.ios',
                    allowed: (previous.allowedSites || []).join('\n'),
                    blocked: (previous.blockedSites || []).join('\n'),
                    account: previous.workAccount || ''
                };
                return;
            }
            vm.chooseCommand(vm.actions.find(function (item) { return item.value === 'configureApp'; }));
            vm.form.bundleID = app.bundleID;
            vm.selectTab('commands');
        };
        function workAppSetting(bundleID) {
            return (vm.device.workAppSettings || []).find(function (setting) { return setting.bundleID === bundleID; });
        }
        vm.appSettingsState = function (app) {
            var setting = workAppSetting(app.bundleID);
            if (!setting) return '';
            if (setting.state === 'acknowledged') return 'iPhone accepted settings';
            if (setting.state === 'error') return 'Settings rejected';
            return 'Awaiting iPhone';
        };
        vm.saveAppSettings = function () {
            var id = vm.device.deviceID;
            var draft = vm.appSettingsDraft;
            function lines(value) {
                return value.split(/\r?\n/).map(function (line) { return line.trim(); }).filter(Boolean);
            }
            var request = { action: 'configureWorkApp', bundleID: draft.bundleID };
            if (draft.chrome) {
                request.allowedSites = lines(draft.allowed || '');
                request.blockedSites = lines(draft.blocked || '');
            } else {
                request.workAccount = draft.account;
            }
            run(function () {
                return queueAppCommand(id, request).then(function () {
                    vm.appSettingsDraft = null;
                    return show(id, false);
                });
            });
        };
        vm.openAppWithdrawal = function (app) {
            if (!app.declarativeAssignment || !app.declarativeAssignment.payload) return;
            vm.chooseCommand(vm.actions.find(function (item) { return item.value === 'removeDeclarativeApp'; }));
            vm.form.bundleID = app.bundleID;
            vm.selectTab('commands');
        };
        vm.refreshApps = function () {
            var id = vm.device.deviceID;
            run(function () {
                var work = vm.isSimulator() ? refreshSimulatorApps(id) : queueAppCommand(id, { action: 'apps' }).then(function () {
                    if (!vm.isWorkEnrollment()) return queueAppCommand(id, { action: 'installedApps' });
                });
                return work.then(function () {
                    if (closed) return;
                    vm.notice = vm.isSimulator() ? 'App inventory refreshed.' : 'App inventory requested.';
                    return show(id, false);
                });
            });
        };
        vm.checkingManagedApps = function () {
            return (vm.device.commands || []).some(function (command) {
                return command.action === 'apps' && ['queued', 'sent'].indexOf(command.state) !== -1;
            });
        };
        vm.checkManagedApps = function () {
            var id = vm.device.deviceID;
            return run(function () {
                return queueAppCommand(id, { action: 'apps' }).then(function () { return show(id, false); });
            });
        };
        vm.openWorkAppInstall = function () {
            vm.chooseCommand(vm.actions.find(function (item) { return item.value === 'installApp'; }));
            vm.selectTab('commands');
        };
        vm.appCommand = function (app, operation) {
            if (vm.device.enrollment !== 'enrolled') return;
            if (operation === 'access' && vm.device.appLaunchAvailable && app.canRestrict && !app.pendingAccess) {
                return vm.setAppLaunch(app.bundleID, !app.blocked);
            }
            var id = vm.device.deviceID;
            var payload;
            if (operation === 'update' && vm.isWorkEnrollment() && app.managedState === 'Managed' &&
                app.assignment && !app.declarativeAssignment) {
                var entry = app.assignment;
                payload = { action: 'installApp', storeID: entry.storeID, manifestURL: entry.manifestURL,
                    deviceLicensed: entry.deviceLicensed, userLicensed: entry.userLicensed };
            } else if (operation === 'update' && app.canUpdate) {
                payload = { action: 'updateApp', bundleID: app.bundleID };
            } else if (operation === 'remove' && app.managedState === 'Managed' &&
                (vm.isSimulator() || vm.appRemoval === app.bundleID)) {
                payload = { action: 'removeApp', bundleID: app.bundleID };
            } else if (operation === 'access' && vm.isSimulator() && app.canRestrict) {
                payload = { action: 'simulatorAppAccess', bundleID: app.bundleID, blocked: !app.blocked };
            } else return;

            run(function () {
                var simulator = vm.isSimulator();
                var work = simulator ? sendToSimulator(id, payload).then(function () {
                    if (!closed) return refreshSimulatorApps(id);
                }) : queueAppCommand(id, payload);
                return work.then(function () {
                    if (closed) return;
                    vm.appRemoval = null;
                    vm.notice = simulator ? 'Simulator acknowledged the change for ' + app.name + '.' :
                        operation === 'update' ? 'Request sent for ' + app.name + '. Check the iPhone for a prompt.' :
                            'Command queued for ' + app.name + '.';
                    return show(id, false);
                });
            });
        };
        function appStoreID(value) {
            var digits = String(value).trim();
            if (!/^\d+$/.test(digits)) {
                var url;
                try { url = new URL(digits); } catch (error) { return null; }
                if (url.protocol !== 'https:' || !['apps.apple.com', 'itunes.apple.com'].includes(url.hostname) ||
                    url.username || url.password || url.port) return null;
                var match = url.pathname.match(/^\/(?:[a-z]{2}\/)?app\/(?:[^/]+\/)?id(\d+)\/?$/i);
                if (!match) return null;
                digits = match[1];
            }
            var id = Number(digits);
            return Number.isSafeInteger(id) && id > 0 ? id : null;
        }

        vm.command = function () {
            if (!vm.action || !vm.available(vm.action)) return;
            var selected = vm.action;
            var id = vm.device.deviceID;
            var payload = angular.copy(selected.payload || { action: selected.value });
            try {
                vm.visibleFields().forEach(function (field) {
                    var value = vm.form[field.name];
                    if (value === undefined || value === null || value === '') return;
                    if (field.type === 'json') {
                        payload[field.name] = JSON.parse(value);
                    } else if (field.type === 'lines') {
                        payload[field.name] = value.split(/\r?\n/).map(function (line) { return line.trim(); }).filter(Boolean);
                    } else {
                        payload[field.name] = value;
                    }
                });
            } catch (error) {
                vm.error = 'Check the formatting of the command’s JSON fields.';
                return;
            }
            if (payload.storeID != null) {
                payload.storeID = appStoreID(payload.storeID);
                if (payload.storeID === null) {
                    vm.error = 'Enter an App Store app link or a numeric App Store ID.';
                    return;
                }
            }
            if (vm.isWorkEnrollment() && (selected.value === 'installApp' || selected.value === 'installAgent')) {
                payload.userLicensed = true;
            }
            if (selected.deviceConfirmation) payload.confirm = id;
            run(function () {
                vm.actionReceipt = null;
                if (vm.isSimulator()) {
                    var result = (selected.value === 'blockMaps' || selected.value === 'allowMaps') ?
                        simulatorMapsPolicy(id, selected.value === 'blockMaps') : sendToSimulator(id, payload);
                    return result.then(function (command) {
                        if (closed || !command) return;
                        vm.notice = 'Simulator acknowledged “' + selected.label + '”.';
                        vm.form = {};
                        vm.action = null;
                        return show(id, false);
                    }, function (error) {
                        if (closed) return;
                        failure(error);
                        return show(id, false);
                    });
                }
                var route = selected.value === 'revoke' ? '/revoke' :
                    selected.value === 'installAgent' ? '/install-agent' : '/commands';
                var body = payload;
                if (selected.companyMail && vm.device.companyMailAvailable !== true) {
                    route = '/company-mail';
                    body = { email: payload.email };
                }
                return api('POST', 'devices/' + id + route, body).then(function (receipt) {
                    if (closed || !vm.device || vm.device.deviceID !== id) return;
                    if ((selected.deviceConfirmation || selected.profileReceipt) && receipt.commandID) {
                        vm.actionReceipt = { id: receipt.commandID, label: selected.label, profile: selected.profileReceipt === true };
                    } else {
                        vm.notice = route === '/revoke' ? 'Server access revoked.' : selected.appLicensing ?
                            'License request queued. Installation starts after Apple confirms the assignment.' :
                            '“' + selected.label + '” queued. Check Activity for the device reply.';
                    }
                    vm.form = {};
                    vm.action = null;
                    return refresh().then(function () { return show(id, false); });
                });
            });
        };
        vm.saveUpdate = function (remove) {
            run(function () {
                return api(remove ? 'DELETE' : 'PUT', devicePath() + '/software-update', remove ? undefined : vm.update)
                    .then(function () {
                        vm.notice = remove ? 'Update requirement removal queued.' : 'Update requirement queued.';
                        return show(vm.device.deviceID, true);
                    });
            });
        };

        vm.addApp = function () {
            var entry = angular.copy(vm.appDraft);
            if (vm.isWorkEnrollment()) entry.userLicensed = true;
            entry.id = vm.agentOnly ? (entry.id || 'link-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 9)) : entry.bundleID;
            var index = vm.assignment.catalog.findIndex(function (app) { return app.id === entry.id; });
            if (index >= 0) vm.assignment.catalog.splice(index, 1, entry);
            else vm.assignment.catalog.push(entry);
            vm.appDraft = {};
        };
        vm.addResource = function () {
            var entry = angular.copy(vm.resourceDraft);
            entry.id = entry.id || Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 9);
            var index = vm.assignment.resources.findIndex(function (resource) { return resource.id === entry.id; });
            if (index >= 0) vm.assignment.resources.splice(index, 1, entry);
            else vm.assignment.resources.push(entry);
            vm.resourceDraft = {};
        };
        vm.editApp = function (app) { vm.appDraft = angular.copy(app); };
        vm.editResource = function (resource) { vm.resourceDraft = angular.copy(resource); };
        vm.saveAssignments = function () {
            run(function () {
                var payload = angular.copy(vm.assignment);
                if (!payload.support.title && !payload.support.url) payload.support = null;
                return api('PUT', devicePath() + '/content', payload).then(function () {
                    vm.notice = 'Assignments published.';
                    return show(vm.device.deviceID, true);
                });
            });
        };
        vm.sendMessage = function () {
            run(function () {
                return api('POST', devicePath() + '/messages', vm.message).then(function () {
                    vm.notice = 'Message sent to the device inbox.';
                    vm.message = {};
                    return show(vm.device.deviceID, false);
                });
            });
        };
        vm.deleteMessage = function (message) {
            run(function () {
                return api('DELETE', devicePath() + '/messages/' + message.id).then(function () {
                    return show(vm.device.deviceID, false);
                });
            });
        };
        function sendAgentCommand(payload, notice) {
            if (!vm.agentOnly || vm.device.enrollment !== 'paired') return;
            var id = vm.device.deviceID;
            run(function () {
                return api('POST', devicePath() + '/commands', payload).then(function (receipt) {
                    return show(id, false).then(function () {
                        return waitForCommand(id, receipt.commandID, Date.now() + 25000, 'Velox on the iPhone');
                    });
                }).then(function (command) {
                    if (closed || !command) return;
                    if (command.state === 'acknowledged') vm.notice = notice;
                    return show(id, false);
                });
            });
        }
        vm.changeWorkAccess = function (enabled) {
            return sendAgentCommand({ action: 'agentWorkAccess', enabled: enabled }, 'The Velox app acknowledged the change.');
        };
        var selectedDevice = $location.search().device;
        var selectedTab = $location.search().tab;
        if (selectedTab === 'apps') selectedTab = 'work-apps';
        vm.policiesPage = selectedTab === 'policies';
        run(function () {
            return api('GET', 'ade').then(function (status) {
                vm.agentOnly = status.agentOnly === true;
                if (!vm.policiesPage) return refresh();
            }).then(function () {
                if (vm.policiesPage) return;
                if (!vm.agentOnly) pollPermissionAlerts();
                var device = vm.devices.find(function (row) { return row.id === selectedDevice; }) ||
                    vm.devices.find(function (row) { return row.phase === 'enrolled' || row.phase === 'paired'; }) ||
                    vm.devices.find(function (row) { return row.phase === 'pending'; });
                if (!device) return;
                return show(device.id, true).then(function () {
                    if ((!selectedDevice || device.id === selectedDevice) && vm.primaryTabs().concat(vm.moreTabs()).indexOf(selectedTab) !== -1) {
                        vm.selectTab(selectedTab);
                    }
                });
            });
        });
        $scope.$on('$destroy', function () {
            closed = true;
            stopFleetPolling();
            if (permissionPollTimer) $timeout.cancel(permissionPollTimer);
        });
    }).controller('FleetPoliciesController', function ($http, $scope, $timeout, $document, $injector) {
        var vm = this;
        var timer, closed = false, requestNumber = 0;
        var icons = $injector.has('appleBundledAppIcons') ? $injector.get('appleBundledAppIcons') : {};
        vm.types = { blockApps: 'Block apps', workSharing: 'Protect work documents' };
        function request(method, path, data) {
            return $http({ method: method, url: 'rest/private/apple-mdm/policies' + path,
                headers: { 'X-Apple-MDM-Admin': '1' }, data: data }).then(function (res) { return res.data; });
        }
        function failure(err) { vm.error = err.data && err.data.error || 'Couldn’t load the latest policy information.'; }
        function load() {
            var number = ++requestNumber;
            return request('GET', '').then(function (data) {
                if (closed || number !== requestNumber) return;
                var byDevice = {};
                data.deliveries.forEach(function (d) { byDevice[d.device + d.kind] = d; });
                data.policies.forEach(function (p) {
                    p.rows = data.devices.filter(function (d) { return p.scope === 'all' || p.targets.includes(d.id); })
                        .map(function (d) {
                            var delivery = byDevice[d.id + p.kind];
                            return { id: d.id, label: d.label, state: p.enabled ? delivery && delivery.state || 'Waiting for iPhone' :
                                delivery && delivery.clearing && delivery.state !== 'Applied' ? delivery.state : 'Paused' };
                        });
                    p.applied = p.rows.filter(function (row) { return row.state === 'Applied'; }).length;
                });
                vm.pendingRemovals = data.deliveries.filter(function (d) { return d.clearing && d.state !== 'Applied'; })
                    .map(function (d) {
                        var phone = data.devices.find(function (item) { return item.id === d.device; });
                        return { label: phone.label, kind: vm.types[d.kind], state: d.state };
                    });
                vm.data = data;
                vm.error = null;
                vm.current = data.policies.find(function (p) { return p.id === vm.selected; }) || data.policies[0];
            });
        }
        function poll() {
            if (closed) return;
            timer = $timeout(function () {
                if (vm.busy || vm.draft || $document[0].hidden) return poll();
                return load().catch(failure).finally(poll);
            }, 12000);
        }
        function run(fn) {
            if (vm.busy) return;
            vm.busy = true;
            vm.error = null;
            return fn().catch(failure).finally(function () { vm.busy = false; });
        }
        vm.refresh = function () { return run(load); };
        vm.pick = function (p) { vm.selected = p.id; vm.current = p; vm.draft = null; vm.notice = null; };
        vm.edit = function (policy, starter) {
            var draft = policy ? angular.copy(policy) : { name: '', kind: 'blockApps', apps: [], targets: [], scope: 'all', enabled: true };
            if (starter === 'social') {
                draft.name = 'No social media';
                draft.apps = vm.data.catalog.filter(function (app) {
                    return vm.data.socialApps.some(function (id) { return id.toLowerCase() === app.id.toLowerCase(); });
                });
            } else if (starter === 'sharing') { draft.name = 'Protect work documents'; draft.kind = 'workSharing'; }
            vm.draft = draft;
            vm.additionalApp = {};
            vm.choices = vm.data.catalog.slice();
            vm.appSearch = '';
            vm.error = vm.notice = null;
        };
        vm.hasApp = function (app) { return vm.draft.apps.some(function (a) { return a.id === app.id; }); };
        vm.toggleApp = function (app) {
            vm.draft.apps = vm.hasApp(app) ? vm.draft.apps.filter(function (a) { return a.id !== app.id; }) : vm.draft.apps.concat([app]);
        };
        vm.addApp = function () {
            var item = vm.additionalApp;
            var id = (item.id || '').trim(), name = (item.name || '').trim();
            if (!name || id.length >= 200 || !/^[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+$/.test(id)) {
                vm.error = 'Enter the app name and its bundle ID, such as com.example.reader.';
                return;
            }
            var app = vm.choices.find(function (choice) { return choice.id.toLowerCase() === id.toLowerCase(); });
            if (!app) { app = { id: id, name: name }; vm.choices.push(app); }
            if (!vm.hasApp(app)) vm.toggleApp(app);
            vm.additionalApp = {};
            vm.appSearch = app.name;
            vm.error = null;
        };
        vm.togglePhone = function (id) {
            var list = vm.draft.targets, index = list.indexOf(id);
            if (index < 0) list.push(id); else list.splice(index, 1);
        };
        vm.icon = function (app) { return icons[app.id.toLowerCase()] || vm.data.appIcons[app.id.toLowerCase()]; };
        vm.save = function () {
            var d = vm.draft;
            var body = { name: d.name, kind: d.kind, apps: d.apps, targets: d.targets, scope: d.scope, enabled: d.enabled, version: d.version };
            return run(function () {
                return request(d.id ? 'PUT' : 'POST', d.id ? '/' + d.id : '', body).then(function (saved) {
                    vm.selected = saved.id;
                    vm.draft = null;
                    vm.notice = body.enabled ? 'Policy saved. Delivery is tracked below.' : 'Policy paused. Other policies still apply.';
                    return load();
                });
            });
        };
        vm.remove = function (p) {
            return run(function () {
                return request('POST', '/' + p.id + '/remove', { version: p.version }).then(function () {
                    vm.draft = null;
                    vm.notice = 'Policy removed. Other policies still apply.';
                    return load();
                });
            });
        };
        vm.retry = function (p) {
            return run(function () { return request('POST', '/' + p.id + '/retry', {}).then(load); });
        };
        vm.refresh();
        poll();
        $scope.$on('$destroy', function () { closed = true; $timeout.cancel(timer); });
    });
}());
