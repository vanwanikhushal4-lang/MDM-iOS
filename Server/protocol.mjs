import { createHash, randomUUID } from 'node:crypto';
import * as plist from 'plist';

export class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function requireValue(condition, message, status = 400) {
  if (!condition) throw new RequestError(status, message);
}

export function string(value, name, max = 256) {
  requireValue(typeof value === 'string' && value.trim().length > 0 && value.length <= max &&
    !/[\u0000-\u001f\ufffe\uffff]/u.test(value), `Invalid ${name}.`);
  return value.trim();
}

export function identifier(value) {
  requireValue(typeof value === 'string' && /^[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+$/.test(value) &&
    value.length < 200, 'Provide a reverse-DNS identifier.');
  return value;
}

export function httpsURL(value) {
  let url;
  try { url = new URL(value); } catch { throw new RequestError(400, 'Provide a valid HTTPS URL.'); }
  requireValue(url.protocol === 'https:' && !url.username && !url.password, 'Provide a valid HTTPS URL.');
  return url.href;
}

const appleDTD = '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">';
export const writePlist = value => plist.build(value);
export function readPlist(bytes) {
  const xml = bytes.toString('utf8').replace(appleDTD, '');
  requireValue(!/<!\s*(DOCTYPE|ENTITY)/i.test(xml), 'Unsupported XML type.');
  let value;
  try { value = plist.parse(xml); } catch { throw new RequestError(400, 'Invalid property list.'); }
  requireValue(value && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Uint8Array), 'Expected a property list dictionary.');
  return value;
}

function payload(type, id, name, content) {
  return {
    ...content, PayloadType: type, PayloadIdentifier: id, PayloadDisplayName: name,
    PayloadVersion: 1, PayloadUUID: randomUUID().toUpperCase(),
  };
}

function profile(id, name, organization, content) {
  return payload('Configuration', id, name, { PayloadOrganization: organization, PayloadContent: content });
}

export function enrollmentProfile({ organization, base, topic, identity, password, accountEnrollment, serverTrustCA }) {
  const id = 'com.velox.mdm.enrollment';
  const identityPayload = payload('com.apple.security.pkcs12', `${id}.identity`, 'Device Identity', {
    PayloadContent: identity, Password: password, AllowAllAppsAccess: false, KeyIsExtractable: false
  });
  const trust = serverTrustCA ? payload('com.apple.security.root', `${id}.server-trust`, 'Management Server Trust', {
    PayloadContent: serverTrustCA,
  }) : null;
  const mode = accountEnrollment?.mode ?? 'BYOD';
  const mdm = payload('com.apple.mdm', `${id}.mdm`, 'Device Management', {
    IdentityCertificateUUID: identityPayload.PayloadUUID, Topic: topic,
    ...(accountEnrollment ? {
      EnrollmentMode: mode, AssignedManagedAppleID: accountEnrollment.account,
      // Profiles, inventory, security, settings, and managed apps. Whole-device erase and lock are outside work enrollment.
      ...(mode === 'ADDE' ? { AccessRights: 0x1d13 } : {}),
      ...(accountEnrollment.storeID ? { RequiredAppIDForMDM: accountEnrollment.storeID } : {}),
    } : { AccessRights: 0x1f3f }),
    CheckInURL: `${base}/mdm/checkin`, ServerURL: `${base}/mdm/connect`,
    ...(trust ? { CheckInURLPinningCertificateUUIDs: [trust.PayloadUUID], ServerURLPinningCertificateUUIDs: [trust.PayloadUUID] } : {}),
    CheckOutWhenRemoved: true, SignMessage: false,
  });
  return writePlist(profile(id, organization + ' Device Enrollment', organization, [identityPayload, ...(trust ? [trust] : []), mdm]));
}

const restrictionKeys = {
  camera: 'allowCamera',
  screenshots: 'allowScreenShot',
  appStore: 'allowAppInstallation',
  appRemoval: 'allowAppRemoval',
  factoryReset: 'allowEraseContentAndSettings',
  accountChanges: 'allowAccountModification',
  bluetoothChanges: 'allowBluetoothModification',
  airDrop: 'allowAirDrop',
  airPrint: 'allowAirPrint',
  forceWiFi: 'forceWiFiPowerOn',
  hotspotChanges: 'allowPersonalHotspotModification',
  nfc: 'allowNFC',
  esimChanges: 'allowESIMModification',
  cellularPlanChanges: 'allowCellularPlanModification',
  hostPairing: 'allowHostPairing',
  passcodeChanges: 'allowPasscodeModification',
  managedToPersonal: 'allowOpenFromManagedToUnmanaged',
  personalToManaged: 'allowOpenFromUnmanagedToManaged',
  treatAirDropAsPersonal: 'forceAirDropUnmanaged'
};
const supervisedRestrictions = new Set(['camera', 'appStore', 'appRemoval', 'factoryReset', 'accountChanges',
  'bluetoothChanges', 'airDrop', 'airPrint', 'forceWiFi', 'hotspotChanges', 'nfc', 'esimChanges',
  'cellularPlanChanges', 'hostPairing', 'passcodeChanges']);
const homeScreenProfileID = 'com.velox.mdm.homescreen';
const appLaunchProfilePrefix = 'com.velox.mdm.app-launch.';
const workAppsProfileID = 'com.velox.mdm.work-apps';
export const veloxAppID = 'com.velox.mdm.agent';

export const inventoryCommand = {
  RequestType: 'DeviceInformation',
  Queries: [
    'DeviceName', 'ModelName', 'Model', 'ProductName', 'OSVersion', 'BuildVersion',
    'SerialNumber', 'DeviceCapacity', 'AvailableDeviceCapacity', 'BatteryLevel', 'IsSupervised',
    'IsDeviceLocatorServiceEnabled', 'IsActivationLockEnabled', 'IsMDMLostModeEnabled',
  ],
};

export const userInventoryCommand = {
  RequestType: 'DeviceInformation', Queries: ['ModelName', 'ProductName', 'OSVersion', 'BuildVersion'],
};
const userRestrictions = new Set(['managedToPersonal', 'personalToManaged', 'managedPasteboard', 'treatAirDropAsPersonal']);
const userActions = new Set(['inventory', 'security', 'apps', 'profiles', 'certificates', 'installApp', 'removeApp',
  'configureApp', 'restrictions', 'installProfile', 'removeProfile', 'setupCompanyMail', 'unenroll']);
const userPayloads = new Set(['com.apple.applicationaccess', 'com.apple.wifi.managed', 'com.apple.vpn.managed.applayer',
  'com.apple.mail.managed', 'com.apple.eas.account', 'com.apple.security.scep', 'com.apple.security.pkcs12',
  'com.apple.security.root', 'com.apple.security.pem', 'com.apple.security.acme', 'com.apple.extensiblesso',
  'com.apple.webClip.managed']);
const userRestrictionPayloadKeys = new Set(['PayloadType', 'PayloadVersion', 'PayloadIdentifier', 'PayloadUUID',
  'PayloadDisplayName', 'PayloadDescription', 'PayloadOrganization', ...Array.from(userRestrictions).map(
    name => restrictionKeys[name] ?? 'requireManagedPasteboard')]);

export function requireUserLicensedApp(input) {
  requireValue(input.storeID != null && input.userLicensed === true && input.deviceLicensed !== true && input.manifestURL == null,
    'User Enrollment requires an Apps and Books license assigned to the Managed Apple Account.', 409);
}

export const securityCommand = { RequestType: 'SecurityInfo' };

export function managedInstall(input, configuration) {
  const storeID = input.storeID;
  const manifest = input.manifestURL;
  requireValue((storeID != null) !== (manifest != null), 'Provide exactly one app identifier or enterprise manifest.');
  requireValue(storeID == null || (Number.isSafeInteger(storeID) && storeID > 0), 'Invalid App Store ID.');
  return {
    RequestType: 'InstallApplication',
    ...(storeID != null ? { iTunesStoreID: storeID } : { ManifestURL: httpsURL(manifest) }),
    ...((input.deviceLicensed === true || input.userLicensed === true) && storeID != null ? { Options: { PurchaseMethod: 1 } } : {}),
    ...(configuration ? { Configuration: configuration } : {}),
    InstallAsManaged: true, ManagementFlags: 5,
  };
}

function appAccessList(input) {
  requireValue(input.allowedApps == null || input.blockedApps == null, 'Choose an allow list or block list.');
  const apps = input.allowedApps ?? input.blockedApps;
  requireValue(Array.isArray(apps) && apps.length > 0 && apps.length <= 200, 'Provide between 1 and 200 app identifiers.');
  return { allow: input.allowedApps != null, identifiers: apps.map(identifier) };
}

export function appAccessDeclaration(input) {
  const { allow, identifiers } = appAccessList(input);
  return { Allowed: { [allow ? 'AllowedApps' : 'DeniedApps']: identifiers.map(AppIdentifier => ({ AppIdentifier })) } };
}

function restrictionProfile(input, supervised, organization) {
  const id = 'com.velox.mdm.restrictions';
  const settings = {};
  for (const [name, key] of Object.entries(restrictionKeys)) {
    if (!(name in input)) continue;
    requireValue(typeof input[name] === 'boolean', `Invalid ${name} setting.`);
    requireValue(supervised || !supervisedRestrictions.has(name), `${name} requires supervision.`, 409);
    settings[key] = input[name];
  }
  if (input.managedPasteboard !== undefined) {
    requireValue(typeof input.managedPasteboard === 'boolean', 'Invalid managed pasteboard setting.');
    settings.requireManagedPasteboard = input.managedPasteboard;
  }
  if (input.allowedApps !== undefined || input.blockedApps !== undefined) {
    requireValue(supervised, 'App allow and block lists require supervision.', 409);
    const { allow, identifiers } = appAccessList(input);
    settings[allow ? 'allowListedAppBundleIDs' : 'blockedAppBundleIDs'] = identifiers;
  }
  requireValue(Object.keys(settings).length > 0, 'Specify a restriction.');
  return wrapProfile(id, 'Device Restrictions', organization, 'com.apple.applicationaccess', settings);
}

function wrapProfile(id, title, organization, type, settings) {
  return {
    RequestType: 'InstallProfile',
    Payload: Buffer.from(writePlist(profile(id, title, organization, [payload(type, `${id}.settings`, title, settings)]))),
  };
}

function companyMailProfile(input, organization) {
  requireValue(Object.keys(input).every(key => key === 'action' || key === 'email'),
    'Provide only the Microsoft 365 work email for Apple Mail.');
  const email = string(input.email, 'Microsoft 365 work email', 254);
  requireValue(/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(email), 'Enter a Microsoft 365 work email address.');
  const mailboxID = createHash('sha256').update(email.toLowerCase()).digest('hex').slice(0, 24);
  const title = 'Company Mail (' + email + ')';
  return wrapProfile('com.velox.mdm.company-mail.' + mailboxID, title, organization, 'com.apple.eas.account', {
    Host: 'outlook.office365.com', EmailAddress: email, UserName: email,
    SSL: true, OAuth: true, MailNumberOfPastDaysToSync: 7, EnableMail: true,
    EnableCalendars: false, EnableContacts: false, EnableNotes: false, EnableReminders: false,
  });
}

function iconPages(icons, size) {
  return Array.from({ length: Math.ceil(icons.length / size) }, (_, page) =>
    icons.slice(page * size, (page + 1) * size));
}

function homeScreenProfile(input, organization, catalog) {
  const dock = input.dock ?? [];
  requireValue(Array.isArray(dock) && dock.length <= 4, 'The Dock supports up to four app bundle IDs.');
  const dockIDs = dock.map(identifier);
  requireValue(new Set(dockIDs).size === dockIDs.length, 'Each Dock app must be listed once.');
  const appIDs = [...new Set(catalog.map(app => app.bundleID))].filter(id => !dockIDs.includes(id));
  const folder = input.folderName == null ? null : string(input.folderName, 'work folder name', 64);
  requireValue(dockIDs.length || appIDs.length, 'Publish app assignments or enter Dock apps before applying a layout.');
  requireValue(!folder || appIDs.length, 'Publish an app outside the Dock to create a work folder.');
  const appIcon = id => ({ Type: 'Application', BundleID: id });
  const icons = appIDs.map(appIcon);
  const pages = folder
    ? [[{ Type: 'Folder', DisplayName: folder, Pages: iconPages(icons, 9) }]]
    : iconPages(icons, 20);
  return wrapProfile(homeScreenProfileID, 'Velox Home Screen Layout', organization, 'com.apple.homescreenlayout', {
    ...(dockIDs.length ? { Dock: dockIDs.map(appIcon) } : {}),
    ...(pages.length ? { Pages: pages } : {}),
  });
}

function integer(value, name, min, max) {
  requireValue(Number.isInteger(value) && value >= min && value <= max, `Invalid ${name}.`);
  return value;
}

export function buildCommand(action, input, context) {
  const { supervised, organization, unlockToken, deviceID, userEnrollment, catalog = [] } = context;
  const supervisedOnly = ['restart', 'shutdown', 'kiosk', 'exitKiosk', 'lostMode', 'endLostMode', 'lostLocation',
    'lostSound', 'homeScreenLayout', 'removeHomeScreenLayout'];
  requireValue(!userEnrollment || userActions.has(action), 'This command requires Device Enrollment.', 409);
  requireValue(supervised || !supervisedOnly.includes(action), 'This command requires supervision confirmed by Apple inventory.', 409);
  switch (action) {
    case 'inventory': return userEnrollment ? userInventoryCommand : inventoryCommand;
    case 'security': return securityCommand;
    case 'apps': return { RequestType: 'ManagedApplicationList' };
    case 'installedApps': return { RequestType: 'InstalledApplicationList',
      Items: ['Identifier', 'Name', 'ShortVersion', 'AppStoreVendable', 'DeviceBasedVPP', 'IsAppClip', 'Installing'] };
    case 'profiles': return { RequestType: 'ProfileList' };
    case 'setupCompanyMail': return companyMailProfile(input, organization);
    case 'certificates': return { RequestType: 'CertificateList', ManagedOnly: true };
    case 'effectiveRestrictions': return { RequestType: 'Restrictions', ProfileRestrictions: false };
    case 'lock': return { RequestType: 'DeviceLock' };
    case 'restart': return { RequestType: 'RestartDevice' };
    case 'shutdown': return { RequestType: 'ShutDownDevice' };
    case 'erase':
      requireValue(input.confirm === deviceID, 'Confirm erase with the exact device ID.');
      return { RequestType: 'EraseDevice' };
    case 'clearPasscode':
      requireValue(input.confirm === deviceID, 'Confirm passcode removal with the exact device ID.');
      requireValue(unlockToken, 'The device has not supplied an unlock token.', 409);
      return { RequestType: 'ClearPasscode', UnlockToken: unlockToken };
    case 'installApp':
      if (userEnrollment) requireUserLicensedApp(input);
      return managedInstall(input);
    case 'removeApp': return { RequestType: 'RemoveApplication', Identifier: identifier(input.bundleID) };
    case 'kiosk':
      return wrapProfile('com.velox.mdm.kiosk', 'Single App Mode', organization, 'com.apple.app.lock', {
        App: { Identifier: identifier(input.bundleID) },
      });
    case 'exitKiosk': return { RequestType: 'RemoveProfile', Identifier: 'com.velox.mdm.kiosk' };
    case 'homeScreenLayout': return homeScreenProfile(input, organization, catalog);
    case 'removeHomeScreenLayout': return { RequestType: 'RemoveProfile', Identifier: homeScreenProfileID };
    case 'lostMode': return {
      RequestType: 'EnableLostMode', Message: string(input.message, 'Lost Mode message'),
      ...(input.phone ? { PhoneNumber: string(input.phone, 'phone number', 32) } : {}),
      ...(input.footnote ? { Footnote: string(input.footnote, 'footnote') } : {}),
    };
    case 'endLostMode': return { RequestType: 'DisableLostMode' };
    case 'lostLocation': return { RequestType: 'DeviceLocation' };
    case 'lostSound': return { RequestType: 'PlayLostModeSound' };
    case 'restrictions':
      requireValue(!userEnrollment || Object.keys(input).every(key => key === 'action' || userRestrictions.has(key)),
        'User Enrollment restrictions apply to managed data sharing.', 409);
      return restrictionProfile(input, supervised, organization);
    case 'passcode': return wrapProfile('com.velox.mdm.passcode', 'Passcode Policy', organization, 'com.apple.mobiledevice.passwordpolicy', {
      forcePIN: true, minLength: integer(input.minLength ?? 6, 'passcode length', 4, 16),
      requireAlphanumeric: input.alphanumeric === true, allowSimple: input.allowSimple === true,
      ...(input.maxInactivity != null ? { maxInactivity: integer(input.maxInactivity, 'auto-lock interval', 1, 15) } : {}),
    });
    case 'configureApp':
      requireValue(input.configuration && Object.getPrototypeOf(input.configuration) === Object.prototype, 'Provide an app configuration dictionary.');
      return { RequestType: 'Settings', Settings: [{
        Item: 'ApplicationConfiguration', Identifier: identifier(input.bundleID), Configuration: input.configuration
      }] };
    case 'removeProfile': {
      const id = identifier(input.identifier);
      requireValue(id !== 'com.velox.mdm.enrollment', 'Use the retirement workflow to remove enrollment.');
      requireValue(!id.startsWith(appLaunchProfilePrefix), 'Remove this block from the Apps tab.');
      requireValue(id !== workAppsProfileID, 'Remove this restriction from Work apps.');
      return { RequestType: 'RemoveProfile', Identifier: id };
    }
    case 'installProfile': {
      requireValue(typeof input.profile === 'string', 'Provide an XML mobileconfig profile.');
      const config = readPlist(Buffer.from(input.profile));
      requireValue(config.PayloadType === 'Configuration' && Array.isArray(config.PayloadContent) &&
        config.PayloadContent.length > 0 && config.PayloadContent.every(item =>
          item && typeof item.PayloadType === 'string' && !['Configuration', 'com.apple.mdm'].includes(item.PayloadType)),
      'Provide a settings profile without an enrollment payload.');
      requireValue(identifier(config.PayloadIdentifier) !== 'com.velox.mdm.enrollment', 'The enrollment identifier is reserved.');
      requireValue(!config.PayloadIdentifier.startsWith(appLaunchProfilePrefix), 'Set this block from the Apps tab.');
      requireValue(config.PayloadIdentifier !== workAppsProfileID, 'Set this restriction from Work apps.');
      if (userEnrollment) requireValue(config.PayloadContent.every(item => userPayloads.has(item.PayloadType) &&
        (item.PayloadType !== 'com.apple.applicationaccess' || Object.keys(item).every(key => userRestrictionPayloadKeys.has(key)))),
      'This profile contains settings outside the supported User Enrollment scope.', 409);
      return { RequestType: 'InstallProfile', Payload: Buffer.from(input.profile) };
    }
    default: throw new RequestError(400, 'Unknown management action.');
  }
}

export function appLaunchProfileCommand(profileKey, bundleID, blocked, organization) {
  const profileID = appLaunchProfilePrefix + profileKey;
  return blocked
    ? wrapProfile(profileID, 'Velox app launch block', organization, 'com.apple.applicationaccess', { blockedAppBundleIDs: [bundleID] })
    : { RequestType: 'RemoveProfile', Identifier: profileID };
}

export function fleetProfileCommand(kind, desired, organization) {
  const id = 'com.velox.mdm.fleet.' + kind;
  if (!desired.length) return { RequestType: 'RemoveProfile', Identifier: id };
  const sharing = kind === 'workSharing';
  return wrapProfile(id, sharing ? 'Work document sharing' : 'Blocked apps', organization, 'com.apple.applicationaccess',
    sharing ? { allowOpenFromManagedToUnmanaged: false, requireManagedPasteboard: true } : { blockedAppBundleIDs: desired });
}

export function workAppsProfileCommand(apps, restricted, organization) {
  return restricted
    ? wrapProfile(workAppsProfileID, 'Velox Work Apps', organization, 'com.apple.applicationaccess',
      { allowListedAppBundleIDs: [veloxAppID, ...apps] })
    : { RequestType: 'RemoveProfile', Identifier: workAppsProfileID };
}

export function simulatorAppAccessCommand(bundleID, blocked) {
  const id = 'com.velox.simulator.appaccess.' + identifier(bundleID);
  requireValue(typeof blocked === 'boolean', 'Choose whether to block the app.');
  return blocked
    ? wrapProfile(id, 'Simulator app access', 'Velox Simulator', 'com.apple.applicationaccess', { blockedAppBundleIDs: [bundleID] })
    : { RequestType: 'RemoveProfile', Identifier: id };
}

export function softwareDeclaration(input) {
  const version = string(input.version, 'target OS version', 20);
  const deadline = string(input.deadline, 'local update deadline', 24);
  requireValue(/^\d+\.\d+(?:\.\d+)?$/.test(version), 'Use a version such as 26.5.');
  requireValue(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d$/.test(deadline) &&
    Number.isFinite(Date.parse(deadline + 'Z')) && new Date(deadline + 'Z').toISOString().slice(0, 19) === deadline,
  'Use a valid local date-time in YYYY-MM-DDTHH:mm:ss format.');
  return {
    TargetOSVersion: version, TargetLocalDateTime: deadline,
    ...(input.build ? { TargetBuildVersion: string(input.build, 'target build', 32) } : {}),
    ...(input.detailsURL ? { DetailsURL: httpsURL(input.detailsURL) } : {}),
  };
}
