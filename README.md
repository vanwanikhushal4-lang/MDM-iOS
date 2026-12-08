# Velox MDM for iPhone and iPad

Velox MDM is the organization-facing iOS and iPadOS companion to the supplied Headwind/Velox Android agent. The SwiftUI app handles the employee workflow. Apple’s MDM client enrolls the device, applies policies, and executes commands from the Apple MDM service. The Headwind integration adds **Apple devices** to the existing admin console.

## Build the iOS app

Open [VeloxMDM.xcodeproj](VeloxMDM.xcodeproj), select the **VeloxMDM** scheme, and run on an iPhone or iPad simulator. The app requires iOS or iPadOS 18 or later. After adding sources or changing the project settings in [project.yml](project.yml), run `xcodegen generate`.

For physical devices, select your Apple Developer team under **Signing & Capabilities** and use the bundle ID assigned to this app. Deploy directly for testing or use your organization’s approved app distribution. A development-signed build can test the agent UI. Apple enrollment and command delivery require a reachable HTTPS MDM endpoint and real MDM push credentials.

## Run the Apple MDM service

Use Node.js 24 or later and OpenSSL 3. The service uses SQLite and a persistent database directory. Run one service and database per organization whose Apple fleet is managed through Headwind.

| Environment variable | Value |
| --- | --- |
| `MDM_BASE_URL` | Public HTTPS origin used by the iPhone and by Headwind, such as `https://apple-mdm.example.com` |
| `MDM_ORGANIZATION` | Organization name displayed in the app and enrollment profile |
| `MDM_TLS_CERT`, `MDM_TLS_KEY` | HTTPS certificate chain and key for that origin |
| `MDM_TLS_TRUST_CA` | Optional private HTTPS root in PEM or DER format. New profiles include it and pin the Apple MDM connections to it. |
| `MDM_APNS_CERT`, `MDM_APNS_KEY` | Apple MDM push certificate and matching PEM key |
| `MDM_APNS_TOPIC` | Certificate subject UID, of the form `com.apple.mgmt.External.…` |
| `MDM_CA_CERT`, `MDM_CA_KEY` | Dedicated device-identity CA certificate and key with `CA:TRUE` |
| `MDM_PROFILE_CERT`, `MDM_PROFILE_KEY` | CMS profile-signing certificate and key |
| `MDM_PROFILE_CHAIN` | Optional PEM intermediate chain for the profile signer |
| `MDM_ADMIN_TOKEN` | Random base64url bearer token shared with the Headwind server only |
| `MDM_STORAGE_KEY` | Independent, random 32-byte base64url key for encrypting APNs credentials and queued commands at rest |
| `MDM_DB_PATH`, `MDM_BIND`, `MDM_PORT` | Defaults to `var/mdm.sqlite`, `0.0.0.0`, and `8443` |
| `MDM_IDENTITY_DAYS` | Device identity lifetime, default 365 days. Plan profile replacement before expiry. |

Generate each random secret independently with `node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"`. Provide environment values through the deployment’s secret store and keep the SQLite database and storage key backed up. Preserve the APNs MDM topic on certificate renewal so devices can continue to receive pushes.

Run `npm ci` and `npm start` from [Server](Server). Use `npm start -- --check-config` to validate the environment and certificate/key pairs before opening a listener or database. If the public origin uses a different port from the listener, use TCP forwarding or TLS passthrough. Apple requests authenticate with a client certificate at the Node TLS endpoint. Client identity is verified directly at that endpoint. Allow outbound connection to `api.push.apple.com:443`.

For Wi‑Fi staging, use an HTTPS hostname or address that the iPhone and Headwind can both reach. Configure `MDM_TLS_TRUST_CA` if the enrollment profile needs to carry the MDM server's private HTTPS root. Safari still needs to reach the invitation before enrollment. A separate CA profile installed manually must be trusted in Certificate Trust Settings. The server address must stay reachable after the iPhone leaves the staging network for off-site management. [Apple’s certificate trust instructions](https://support.apple.com/102390)

### Pair Velox over Wi‑Fi

Set `VELOX_SERVICE_MODE=agent-only` on a separate staging service and give it its own `MDM_DB_PATH`. In this mode the service uses the HTTPS origin, TLS keys, admin token, and storage key. Point the staging Headwind customer at this HTTPS origin and open **Apple devices → Pair a device → Create pairing link**. Scan the QR code from Velox MDM. A private CA can also be scoped to a signed staging app build using `VELOX_STAGING_ORIGIN` and the base64 DER root in `VELOX_STAGING_ROOT_BASE64`.

Publish a work link under **Assignments**, open **Work links** on the iPhone, then select **Pause work access** in Headwind. The foreground agent checks every three seconds, hides its assigned work links and resources, and sends an acknowledgement. **Restore work access** brings them back. IT messages and support stay available. Device-wide controls use the Apple MDM workflow.

## Obtain the Apple MDM Push certificate

1. The Velox Apple Developer Account Holder requests [MDM Vendor CSR Signing certificate access](https://developer.apple.com/help/account/certificates/mdm-vendor-csr-signing-certificate/). After approval, create the vendor certificate using a key controlled by Velox.
2. On the MDM infrastructure, create a separate private key and CSR for the organization's Apple MDM Push certificate. Keep the key on the server or in your secret store. Run from a private directory, using new filenames for each request.

   ```sh
   umask 077
   openssl req -new -newkey rsa:2048 -noenc -subj '/CN=Velox MDM Push' -keyout mdm-push-key.pem -out mdm-push.csr
   ```

3. From [Server](Server), sign that CSR with the vendor certificate's private key and the PEM chain in leaf-to-root order. Include the vendor signing certificate, its Apple WWDR intermediate, and Apple's root.

   ```sh
   node tools/push-request.mjs /private/path/mdm-push.csr /private/path/vendor-key.pem \
     /private/path/vendor-chain.pem /private/path/signed-push-request.plist
   ```

4. The organization uploads only `signed-push-request.plist` at the [Apple Push Certificates Portal](https://identity.apple.com/pushcert) and downloads the MDM Push PEM. Use it as `MDM_APNS_CERT` and the key from step 2 as `MDM_APNS_KEY`. Copy the certificate subject's `UID` into `MDM_APNS_TOPIC`. Use the same organizational Apple Account to renew this certificate and preserve its topic.

For a first test using manual enrollment, also set up a reachable HTTPS hostname and the service's device identity CA and profile signer. The iPhone app-signing certificate, HTTPS server certificate, profile-signing certificate, and MDM Push certificate serve different purposes. Apple Business and a Managed Apple Account are required for the business or school enrollment workflows below. [Apple’s CSR and MDM Push certificate instructions](https://developer.apple.com/documentation/devicemanagement/setting-up-push-notifications-for-your-device-management-customers)

## Add Apple devices to Headwind

Apply the module to a checkout of the supplied `mdm-internal-server`:

```sh
python3 HeadwindIntegration/apply.py /path/to/mdm-internal-server
```

Set `APPLE_MDM_BACKENDS_FILE` in the Headwind/Tomcat environment to a private file with the customer-to-service mapping. Use the Headwind customer ID as the key and keep this file readable by Tomcat only.

```json
{
  "1": {
    "origin": "https://apple-mdm.example.com",
    "token": "value-of-MDM_ADMIN_TOKEN"
  }
}
```

Build and deploy Headwind using its existing Maven and Tomcat setup. An operator with `edit_devices` and fleet-wide access for the assigned customer can open **Apple devices** in the sidebar. Each mapped customer should have its own Apple service and its own admin token. The browser uses the existing Headwind session and the Apple service’s admin token stays on the server.

To refresh the Apple devices web assets in an already integrated staging WAR, run `python3 HeadwindIntegration/package_console.py existing.war updated.war` and deploy `updated.war`. The command updates the console bundle and its browser cache validators.

Active Apple enrollments also appear in the regular **Devices** table for those operators. Use the platform filter to show only iPhones and iPads, or select the device name to open Apple management. The list reads each enrollment from the customer’s Apple service. The Android list continues to use Headwind’s PostgreSQL device records.

Use **Work apps** to see apps installed through MDM and confirmed by the iPhone. Select **Install app** to search the App Store or enter its link or numeric ID. The iPhone companion shows the same confirmed list after it syncs. **More → Lockdown Mode** holds the separate allow list. App icons use bundled images and Apple App Store artwork when available. Set `MDM_APP_STORE_COUNTRY` to the fleet’s two-letter storefront code. The default is `US`. [Apple’s device management commands](https://developer.apple.com/documentation/devicemanagement/commands-and-queries)

To bring an eligible, already-installed App Store app under management, open **Apps → Refresh apps**, find the app and choose **Manage**. On an unsupervised iPhone, the user accepts the management prompt in iOS. Check the app’s status in **Apps**. Once iOS reports **Managed**, open the app’s **Details** for **Update**, **Configure**, and **Remove** where applicable. Removing the app also removes its local app data. [Apple’s managed app distribution guide](https://support.apple.com/guide/deployment/distribute-managed-apps-dep575bfed86/web)

## Enroll and manage a test device

1. Open **Apple devices**, open **Enroll a device**, enter a device label, and choose **Create enrollment link**.
2. Open the invitation in Safari on the device and select **Download enrollment profile**. For a pilot that also uses the agent, open the invitation in Velox MDM and select **Continue → Download profile**.
3. Open **Settings → Profile Downloaded** and install the profile within 8 minutes of downloading it. The invitation and profile download are single-use. [Apple's profile installation instructions](https://support.apple.com/en-us/102400)
4. Wait for **Enrolled** in Headwind. If you used the app to start enrollment, you can also select **Check enrollment** in Velox MDM. The enrollment updates after iOS sends its authenticated MDM token update.
5. In Headwind, select the device and start with **Query device inventory**. Verify the command reaches **Acknowledged**. Supervision comes from the inventory response. For supervised-only features, prepare a dedicated supervised test device separately.
6. Use **Actions** to send commands and **Activity** to see their results. Open **More** for **Assignments**, **Messages**, and **Software updates** where available.

The Velox app checks in over HTTPS on activation and every 15 seconds while open for changes to its inbox, assignments and status. iOS schedules background refresh. For device-wide commands, the service uses Apple's MDM push certificate to wake the enrolled iPhone, and iOS retrieves and acknowledges the command directly over HTTPS. The admin console and Velox app can both be closed while the server delivers a queued command. To verify this on a physical test device, disconnect USB, close the Velox app, switch to a network that can reach the service, and request inventory. The command must reach **Acknowledged** and update **Last MDM check-in**. On a supervised device, then block and restore an app under **Apps** and confirm the result on the device.

In **Activity → Technical reports**, **Last MDM push** shows Apple’s most recent push response. Use **Device acknowledged** and the reply time in the activity row to see when iOS responded.

**Query managed certificates** reports the name, kind, and expiry of installed MDM certificates for Device Enrollment or User Enrollment. The report is available to console operators and excludes the raw certificate data. [Apple's Certificate List command](https://developer.apple.com/documentation/devicemanagement/certificate-list-command)

On a supervised device, **Apply Home Screen layout** places the published apps in assignment order, with optional Dock apps and a work folder. Install the apps that should appear on the Home Screen. **Remove Home Screen layout** removes the layout profile. After applying or removing the layout, check command history and the refreshed profile inventory.

On supervised iPhones and iPads with iOS or iPadOS 27 and later, use **Set app access** and **Remove app access policy** to manage the declarative app launch policy. On earlier releases use the allow or block list in **Set restrictions**. If an upgraded device already has a legacy app list, replace or remove that restrictions profile as part of migration and retain any other restrictions the device needs. **Set restrictions** also controls how managed documents and clipboard contents can move between apps. [Apple’s app access documentation](https://developer.apple.com/documentation/devicemanagement/allowing-and-denying-apps-and-binaries)

For Device Enrollment, use **Query effective restrictions** after the restrictions profile is acknowledged. Open **Restrictions reported by iOS** in the query’s command history entry to see the device’s merged restrictions. For iOS 27 declarative app access, check the declarative status report under **More → Software updates**. To verify enforcement on the iPhone, try opening a blocked app and sharing a synthetic work document before applying the rules, after applying them, and after removing them. [Apple’s Restrictions command](https://developer.apple.com/documentation/devicemanagement/restrictions-command)

App Store distribution requires Apple’s availability and approval rules. Use **Install or update managed app** if a device or user already has an Apps and Books license. Enterprise installation requires a valid signed manifest and distribution certificate. Configuration profiles can carry Wi‑Fi, VPN, certificates, mail, web clips, or other Apple payloads supported by the device’s enrollment and OS.

### Assign an Apps and Books device license and install an app

Set `MDM_APPS_BOOKS_TOKEN` to the path of the Apps and Books location token downloaded by the organization's content manager. Choose a location assigned to this MDM service. Acquire the app in that location before deploying it. [Apple’s Apps and Books setup](https://developer.apple.com/documentation/devicemanagement/getting-started-with-the-management-api)

For a physical Device Enrollment, run **Actions → Reports → Query device inventory** to populate the serial number. In **Actions → Apps**, choose **Assign license and install app** and enter the App Store ID. Velox reuses an existing device assignment or waits for Apple's assignment to complete before sending the install. **Activity** records the license confirmation and device reply. Apple Business remains the place to reclaim these licenses. [Apple’s asset management API](https://developer.apple.com/documentation/devicemanagement/managing-assets)

### Require an app to stay installed

In **Actions → Apps**, choose **Require a managed app** and enter its bundle ID. Use an assigned Apps and Books license for an App Store app or a signed enterprise manifest on Device Enrollment. On iOS 26 or later, set automatic updates or pin an App Store external version ID. On supervised devices running iOS 26 or later, you can also control automatic downloads over cellular. **Activity → Technical reports → Required app assignments** shows the configuration state and the app state reported by iOS. **Withdraw and uninstall required app** prompts for the bundle ID and removes the assignment, which causes iOS to uninstall the app. [Apple’s declarative app configuration](https://developer.apple.com/documentation/devicemanagement/appmanaged) · [Apple’s app status report](https://developer.apple.com/documentation/devicemanagement/processing-status-for-managed-apps)

**Remove enrollment and managed data** submits an Apple MDM command. **Revoke server access** immediately retires the server-side enrollment. After a revocation, remove the old profile from the device directly before pairing it again.

## Automated Device Enrollment with Apple Business

Create an external device management service in Apple Business or Apple School Manager, upload its public certificate, and assign your organization-owned iPhones and iPads to it. Decrypt the downloaded server token with the corresponding private key and place the JSON in the service's secret store. For a S/MIME token, use `openssl cms -decrypt -in server-token.p7m -recip server.pem -inkey server-key.pem -out token.json` with private file permissions. Add `-inform DER` for a binary token file. [Apple’s ADE server-token documentation](https://developer.apple.com/documentation/devicemanagement/authenticating-for-automated-device-enrollment)

| Environment variable | Value |
| --- | --- |
| `MDM_ADE_SERVER_TOKEN` | Path to the decrypted Apple Business server token JSON |
| `MDM_ADE_DEVICE_CA` | PEM bundle of the Apple device-identity CA certificates approved to validate Setup Assistant’s signed device information |
| `MDM_ADE_ENROLLMENT_KEY` | A separate random 32-byte base64url secret for the Setup Assistant enrollment URL |
| `MDM_ADE_AGENT_STORE_ID` | Optional App Store ID for automatically installing Velox MDM with a previously assigned Apps and Books device license |
| `MDM_ADE_AGENT_MANIFEST_URL` | Optional HTTPS enterprise manifest for automatic Velox MDM installation. Choose one distribution method. |

Assign the enrollment profile for a serial number with the authenticated admin endpoint `POST /api/admin/ade/assign`. This makes management mandatory and non-removable during Setup Assistant. At a new device’s first activation, the service verifies its signed device information and checks the profile assignment with Apple before issuing MDM credentials. The device appears in the fleet after profile issuance. A valid Apple MDM push token moves the device to **Enrolled**. With automatic agent installation configured, the device receives the app and its managed credentials through the MDM command queue. [Apple’s enrollment profiles](https://developer.apple.com/documentation/devicemanagement/deploying-device-management-enrollment-profiles) · [Signed device information](https://developer.apple.com/documentation/devicemanagement/machineinfo/)

`POST /api/admin/ade/unassign` changes the next activation and leaves installed management in place. **Revoke server access** also suspends future automated enrollment for that device until the profile is assigned again. Keep the enrollment key stable for assigned devices. Assign the new profile before devices activate if the enrollment URL changes. [Apple’s profile removal API](https://developer.apple.com/documentation/devicemanagement/clear-device-profile)

## Account-driven work enrollment

Configure `MDM_BYOD_DOMAINS` with a comma-separated list of Managed Apple Account domains. Set `MDM_BYOD_DEVICE_CA` to the approved Apple device identity CA bundle. If Velox MDM is distributed through Apple Business Apps and Books, set `MDM_BYOD_AGENT_STORE_ID` and assign its app license to the employee's Managed Apple Account so the service can install and configure it during enrollment. [Apple’s app distribution guide](https://support.apple.com/guide/deployment/dep7cef2e0ea/web)

Publish the discovery endpoint at `https://<managed-account-domain>/.well-known/com.apple.remotemanagement`. When discovery runs on a separate hostname, forward the request to the same path at the Velox MDM origin and preserve Apple's `user-identifier` and `model-family` query parameters. Apple Business can also provide discovery for supported devices. [Apple’s account-driven enrollment instructions](https://developer.apple.com/documentation/devicemanagement/implementing-the-simple-authentication-account-driven-enrollment-flow)

Create a one-time code using the authenticated admin endpoint `POST /api/admin/byod/invites`. Supply the Managed Apple Account and use mode `ADDE` for a company device or `BYOD` for a personal device. The employee starts enrollment under **Settings → General → VPN & Device Management → Sign In to Work or School Account**, enters the code on the Velox page, then signs in to their Managed Apple Account in Settings. The code is valid for one hour. Both enrollment options keep iPhones unsupervised. If Velox MDM wasn't configured for automatic installation, use **Install or reconnect Velox agent** with an assigned Apps and Books app license.

Company work enrollment blocks work-to-personal document sharing and clipboard transfer by default. **Work data** controls both directions and shows when iOS acknowledges the policy. **Remove work access** schedules removal of the enrollment and managed data. Assign licenses in Apps and Books, then install Chrome or Outlook directly from **Apps → Add work apps**. Once managed, both apps have dedicated settings under **Configure**. **Request account reauthentication** in the device’s **Actions** tab invalidates its MDM access token. Give the employee the fresh code so they can authenticate when Settings prompts them. [Apple’s ongoing authorization flow](https://developer.apple.com/documentation/devicemanagement/onboarding-users-with-account-driven-enrollment)

## Company email in Apple Mail

From an enrolled iPhone or iPad in Headwind, open **Actions → Policies → Set up company email** and enter the employee's Microsoft 365 work sign-in address. Headwind installs a managed Exchange account profile over the air. The employee opens Apple Mail and completes Microsoft sign-in when prompted. **Profile installed** confirms the device accepted the profile. Verify sign-in by opening the company inbox in Apple Mail. [Apple's Exchange account profile](https://developer.apple.com/documentation/devicemanagement/exchangeactivesync)

The profile uses Exchange Online, enables Mail, and starts with seven days of email. It uses OAuth with the employee's work account and leaves the password field empty. With **Allow work documents in personal apps** set to **No**, an attachment from the managed mailbox follows Apple's Managed Open In rules. Microsoft 365 must allow Apple Mail to connect to the mailbox. [Apple's managed data guide](https://support.apple.com/guide/deployment/manage-organizational-data-depaa73a4973/web)

## Outlook webmail in Safari

For an enrolled personal iPhone or iPad on iOS 18 or later, install Outlook as a managed app from Headwind and configure the employee’s work email under **Work apps → Outlook → Configure**. In iOS **Settings → Apps → Safari → Extensions**, turn on **Outlook Web Blocker**. The **Device** screen in MDM reports whether iOS says the extension is enabled when the user returns.

The extension blocks Safari document loads on Microsoft's public-cloud Outlook webmail hosts. It leaves Microsoft's sign-in service and personal Outlook.com webmail reachable. Users control the Safari setting on unsupervised devices. Other browsers, personal mail apps, and existing Microsoft sessions are outside its scope.

To verify on a test device, open Outlook webmail in Safari, then sign in fresh in managed Outlook, complete any MFA prompt, and load the mailbox. Check what an already signed-in unmanaged mail app can still do. Turn off the Safari extension and reload webmail to verify that access returns.

## Work Mail with Microsoft 365

Employees use **Mail** in Velox to read their work inbox and preview supported attachments. Headwind enables access per enrolled device and can require a six-digit Work Mail PIN. Velox displays message bodies as plain text and keeps mailbox content in memory. Attachment previews for PDF, PNG, JPEG, and plain text stay in Velox and have no export controls. The feature uses delegated Microsoft Graph Mail permissions and the employee's existing Exchange Online mailbox. [Microsoft Graph Mail permissions](https://learn.microsoft.com/en-us/graph/permissions-reference#mailread)

1. In Microsoft Entra, register a **single-tenant** application. Add a **Web** redirect URI at the public Velox backend origin followed by `/work-mail/microsoft/callback`. Add the delegated Microsoft Graph permissions **User.Read** and **Mail.Read** and configure consent according to your tenant’s policy. The sign-in flow requests `offline_access` for the encrypted server-side refresh credential. [Microsoft Entra authorization code flow](https://learn.microsoft.com/en-us/entra/identity-platform/v2-oauth2-auth-code-flow)
2. Give the Velox backend the tenant and application IDs in `VELOX_MAIL_TENANT_ID` and `VELOX_MAIL_CLIENT_ID`. Put the Entra application secret value into a private file readable by the server process and set `VELOX_MAIL_SECRET_FILE` to its path. Validate the server with `node --env-file=.env main.mjs --check-config` and restart it. Update the Headwind Apple devices module and distribute an iPhone build that includes Work Mail.
3. In Headwind, open an enrolled iPhone and choose **More → Work Mail**. Enter the employee's exact Microsoft work sign-in address, choose whether to require a PIN, then select **Enable Work Mail**. In Velox on the same device, open **Mail** and tap **Sign in with Microsoft**. Microsoft may ask the employee to complete their organization’s usual sign-in checks.
4. Test the inbox, open a message with a supported attachment, and check that the preview stays in Velox. If required, set a PIN, leave Mail, and return to verify the lock. In Headwind, select **Revoke Work Mail access** for the same employee and device. The backend forgets its mailbox grant and blocks further reads immediately. The open Mail view clears at the next access check, and Velox clears in-memory content when the app leaves the foreground. Headwind shows **Open mail cleared on iPhone** once the app confirms the current settings. The original Exchange mailbox stays in Microsoft 365.

## Android feature coverage

| Android workflow | iOS delivery and limits |
| --- | --- |
| Enrollment, configuration sync, device owner | Signed profile-based Device Enrollment, Automated Device Enrollment, and account-driven enrollment for personal and company devices are implemented. Automated and account-driven enrollment use simulated Apple responses in local tests and await live Apple Business verification. |
| Launcher, assigned apps, updates, uninstall, shortcuts | The agent shows confirmed MDM installs and resource links. Apple MDM installs, updates, removes and configures managed apps. Supervised Single App Mode and app allow/block lists are available. A custom replacement Home Screen and arbitrary background app launches have no iOS equivalent. |
| Device policy and work data separation | Passcode rules, camera/screen capture restrictions, managed Open In, managed pasteboard and custom profiles are supported subject to Apple’s controls. Android accessibility hooks, runtime permission grants, per-app overlays and the exact Outlook UI/data controls are platform-specific. |
| Remote device actions | Lock, erase, clear passcode, unenroll, inventory and profiles are implemented via MDM. Restart, shutdown and Managed Lost Mode require supervision. Lost Mode location is available while in Lost Mode. IT can also enable one-time, user-initiated location sharing. Android shell commands, intents and app data clearing have no general iOS MDM equivalent. |
| OS updates | A target OS version and local deadline can be assigned through Apple declarative device management. The target version must be offered by Apple for the device. |
| Inventory, compliance, and logs | Apple MDM supplies device and management inventory and passcode compliance. The agent sends app version, OS version, and battery where available. Storage comes from Apple MDM inventory. Android app-usage telemetry, device logs and routine location tracking are outside this implementation. |
| Messaging and remote support | The iOS inbox supports read receipts and replies. Foreground sync and iOS background refresh retrieve messages. Direct app push and the Android view-only remote-support plugin remain open. IT can publish an external support link. |
| Identity, certificates and email access | Profile installation supports organization-provided Apple certificate and account payloads. Velox identity and provider-side conditional access are separate integrations still needed for parity. |
| Files and plugins | Published resources open as HTTPS links. File access depends on the resource host. iOS apps cannot modify other apps’ private files or offer Android’s inter-app plugin API. |

See Apple’s [device-management command reference](https://support.apple.com/guide/deployment/device-management-command-list-dep789n2k1qp/web), [enrollment methods](https://support.apple.com/guide/deployment/intro-to-apple-device-enrollment-types-dep08f54fcf6/web), [MDM protocol](https://developer.apple.com/documentation/devicemanagement/sending-mdm-commands-to-a-device), and [software update deployment](https://developer.apple.com/documentation/devicemanagement/deploying-software-updates-using-declarative-management).

## Local verification

### Lockdown Mode on a physical iPhone or iPad

For the personal-device POC, set `VELOX_WORK_FOCUS_DEMO=1` on the staging service. Build **VeloxFocusAlerts** with development profiles for the app and its notification service extension. The app needs Family Controls App and Website Usage and Push Notifications for `com.velox.mdm.agent`. Set `VELOX_WORK_FOCUS_APNS_CERT` and `VELOX_WORK_FOCUS_APNS_KEY` to the PEM certificate and key for that app.

1. On the enrolled test device, open Velox. **Set up work app access** appears after the app connects to Headwind. Tap **Continue** and approve the iOS Screen Time and notification prompts. Already-granted permissions carry over.
2. In Headwind, open the device’s **More → Lockdown Mode**, choose 1 to 50 apps to allow, then select **Save work apps**.
3. Use **Turn on Lockdown Mode** and **Turn off Lockdown Mode** in Headwind. Saved changes to the allow list also apply while Lockdown Mode is on. If an app was installed since Velox last opened, open Velox to refresh app access and retry from Headwind.

Screen Time applies to eligible apps. The user can withdraw Screen Time access for Velox in iOS Settings. The app keeps the installed-app mapping on the device. The notification extension checks the current command and reports the result to Headwind in the background. When alerts are disabled, silent push is still available and iOS may defer it. [Apple’s Screen Time authorization](https://developer.apple.com/videos/play/wwdc2022/110336/)

When the device reports that Screen Time access was lost, **Apple devices** shows a red Lockdown Mode alert and cancels any pending Lockdown Mode request. The Apple MDM enrollment stays active. **Check Screen Time access** in Headwind sends a background check, which iOS may defer. **Screen Time connected** appears when Velox confirms that full app and website access is back. If a check is delayed, reopen Velox and finish **Set up work app access** if iOS asks for approval again.

The console-selected app list requires iOS or iPadOS 26.4 or later. Apple limits customer installations using this API to eligible EU devices and Apple Accounts. [Apple’s FamilyActivityData requirements](https://developer.apple.com/documentation/familycontrols/familyactivitydata)

Run `npm test` from [Server](Server) for HTTPS enrollment and MDM-protocol tests using generated certificates and simulated Apple Business and APNs responses. The tests exercise manual and automated profile issuance, Apple Business session rotation, managed agent provisioning, mutually authenticated commands, signed-in agent messaging, declarative synchronization, and retirement.

The **VeloxMDMTests** scheme target tests invite validation. The **VeloxMDMUITests** target uses [the localhost simulator fixture](Server/test/simulator-fixture.mjs), a simulator that trusts its generated test CA, and the fixture’s invitation in the runner environment as `VELOX_QA_INVITE`. Actual Apple enrollment and APNs delivery require physical hardware and deployment credentials.

## Run the interactive iPhone Simulator demo

The demo uses three native apps on a dedicated simulator named with the prefix `Velox `. Work Files and Team Inbox are work apps. Personal Notes is the personal destination. The Velox server issues commands over its development MDM endpoint. A local test client receives them and uses Xcode to install or remove the bundled apps. The local adapter also updates the dedicated Simulator’s app launch restriction store and notifies iOS. SpringBoard enforces the resulting launch blocks for Work Files and Apple Maps. The sample apps apply document-sharing settings inside their own processes. Enrollment and APNs are simulated in this demo.

1. Boot the dedicated simulator in Xcode and copy its UDID from `xcrun simctl list devices booted`. Install the VeloxMDM simulator build on that simulator to use the employee app as well.
2. From the repository root, run `python3 SimulatorDemo/build.py`, then `node SimulatorDemo/run.mjs SIMULATOR_UDID`. The server requires Node.js 24, OpenSSL 3 and the dependencies installed in `Server`.
3. Open [Velox Simulator Controls](http://127.0.0.1:18579/) on the Mac. Remove Team Inbox and check the iPhone Home Screen. Reinstall it and tap its icon. Use **Open on the iPhone** to launch an app. If iOS blocks the launch, the Simulator adapter opens a native **Blocked by Velox MDM** notice with the app’s name. Allow access to restore it. The console also links to the existing Headwind Apple devices component.
4. Open Work Files. Select **Block work to personal** on the Mac. On the iPhone, send the sample to Personal Notes, then to Team Inbox. The first action displays the policy decision. The second opens Team Inbox with the received document. Select **Allow both directions** to repeat the transfer to Personal Notes.
5. Accept the iPhone’s **Open** confirmation when sending a sample to another app for the first time. To replay the checks automatically, run `python3 SimulatorDemo/verify.py SIMULATOR_UDID`. This removes and restores the sample Team Inbox app. It leaves work-to-personal sharing blocked and saves Simulator screenshots and command receipts in `.build/simulator-policy-demo/evidence/`.

To create the Simulator invitation in a local Headwind instance, set `VELOX_HEADWIND_LINK_DIR` to a new absolute path in a private directory before starting `SimulatorDemo/run.mjs`. The adapter creates `backends.json` for Headwind customer `1` and a test CA certificate in that directory. Point the local Headwind instance’s `APPLE_MDM_BACKENDS_FILE` at that file and trust `ca.crt` in its JVM. Open **Apple devices**, create an invitation, and save its URL to `enrollment-url` in the link directory. The adapter redeems the invitation and the iPhone Simulator appears in the fleet. Use **Open the employee app** in Simulator Controls to connect the native agent to the same enrollment.

To exercise **Install or reconnect Velox agent**, set `VELOX_SIM_AGENT_APP` to the path of the built `VeloxMDM.app` for iOS Simulator before starting the adapter. In local Headwind, choose that command and enter `https://demo.invalid/agent.plist` as the enterprise manifest URL. This test URL tells the adapter to install the local build and pass it the managed configuration from the command. You can set `VELOX_SIM_PORT` to run Simulator Controls on another loopback port with a separate test device.

When Headwind identifies the Simulator, **Actions** shows commands supported by the local adapter, including blocking and allowing Maps, installing and removing Team Inbox, and work document-sharing restrictions. The console waits for the adapter to acknowledge the command. On a physical enrolled iPhone or iPad, Velox requests a fresh security report after the device acknowledges a passcode policy. Use **Query passcode and security** to check again after the user updates their passcode.

The **Apps** tab in an expanded Simulator session uses the app list returned by Xcode. It includes ten separately installable native sample work apps and the system apps installed in the particular runtime. Launch access buttons appear for the bundles declared in [the demo catalog](SimulatorDemo/catalog.json). The local adapter applies those launch restrictions to iOS. On a physical enrolled device, the Apple management client receives commands from the reachable HTTPS service and checks in after an APNs wake.

For supervised physical iPhones and iPads, **Apps** can apply or remove a Velox launch block for individual bundles. On iOS 18–26 each block uses a dedicated configuration profile. On iOS 27 and later the controls update the declarative deny list while preserving any existing allow list. Other app restrictions still apply.

On a supervised device, **More → Lockdown Mode** publishes an allow list to iOS. Select from installed and assigned apps or enter an app’s bundle ID. The policy includes Velox so the user can still open the companion app. iOS may also permit essential system apps. iOS 18–26 uses a restrictions profile and iOS 27 or later uses declarative app settings. [Apple’s MDM app access documentation](https://developer.apple.com/documentation/devicemanagement/allowing-and-denying-apps-and-binaries)

The console listens on the Mac’s loopback interface. Stop the demo server with Control-C. Starting a new session creates a fresh local test enrollment and resets the demo policies. The original app launch restriction list is backed up under `.build/simulator-policy-demo/native-baseline/`. To restore it independently while the test simulator is booted, run `python3 SimulatorDemo/native-policy.py SIMULATOR_UDID restore`.
