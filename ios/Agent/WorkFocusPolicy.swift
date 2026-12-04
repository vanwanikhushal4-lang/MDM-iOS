#if VELOX_WORK_FOCUS
import FamilyControls
import Foundation
import ManagedSettings

struct WorkFocusReport: Encodable, Sendable {
    enum State: String, Encodable, Sendable {
        case active, off, permissionRequired
    }
    let state: State
    var confirmedRevision: String? = nil
    var demoConsent: String? = nil
    var appliedCommandID: String? = nil
    var appPushToken: String? = nil
    var focusAlerts: Bool? = nil
    var notificationConfirmed: Bool? = nil
}

struct WorkFocusCommand: Codable, Sendable {
    let id: String
    let enabled: Bool
    let consent: String
    let revision: String?
}

@MainActor
enum WorkFocusSettings {
    static let selectionKey = "work-focus-apps"
    static let confirmationKey = "work-focus-confirmed-revision"
    static let demoConsentKey = "work-focus-demo-consent"
    static let demoDeviceKey = "work-focus-demo-device"
    static let maximum = 50
    static let store = ManagedSettingsStore(named: .init("velox-work-focus"))
    static var appPushToken: String?
#if VELOX_WORK_FOCUS_NOTICE
    static var focusAlerts = false
#endif

    static var approved: Bool { AuthorizationCenter.shared.authorizationStatus == .approved }

    static func savedSelection() -> FamilyActivitySelection {
        if let data = UserDefaults.standard.data(forKey: selectionKey),
           let saved = try? JSONDecoder().decode(FamilyActivitySelection.self, from: data) {
            return saved
        }
        return FamilyActivitySelection(includeEntireCategory: false)
    }

    static func isApplied(_ selection: FamilyActivitySelection) -> Bool {
        isValid(selection) && store.shield.applicationCategories == .all(except: selection.applicationTokens)
    }

    static func isValid(_ selection: FamilyActivitySelection) -> Bool {
        (1...maximum).contains(selection.applicationTokens.count) &&
            selection.categoryTokens.isEmpty && selection.webDomainTokens.isEmpty
    }

    static func report(commandID: String? = nil) -> WorkFocusReport {
        guard approved else { return .init(state: .permissionRequired) }
        let active = isApplied(savedSelection())
        let consent = UserDefaults.standard.string(forKey: demoConsentKey)
#if VELOX_WORK_FOCUS_NOTICE
        let alerts = consent != nil && focusAlerts
#else
        let alerts: Bool? = nil
#endif
        return .init(state: active ? .active : .off,
                     confirmedRevision: active || consent != nil ? UserDefaults.standard.string(forKey: confirmationKey) : nil,
                     demoConsent: consent, appliedCommandID: commandID,
                     appPushToken: consent == nil ? nil : appPushToken, focusAlerts: alerts)
    }

    static func enableDemoControl(deviceID: String) {
        UserDefaults.standard.set(deviceID, forKey: demoDeviceKey)
        UserDefaults.standard.set(UUID().uuidString.lowercased(), forKey: demoConsentKey)
    }

#if VELOX_WORK_FOCUS_NOTICE
    static func prepareNotifications(session: Session, alertsAllowed: Bool) -> Bool {
        let defaults = UserDefaults.standard
        guard alertsAllowed, approved, let deviceID = defaults.string(forKey: demoDeviceKey),
              let consent = defaults.string(forKey: demoConsentKey) else {
            FocusNotificationVault.clear()
            return false
        }
        let revision = defaults.string(forKey: confirmationKey)
        if let snapshot = FocusNotificationVault.read(), snapshot.session == session, snapshot.deviceID == deviceID,
           snapshot.consent == consent, snapshot.revision == revision { return true }
        return FocusNotificationVault.save(.init(session: session, consent: consent, deviceID: deviceID,
                                                  revision: revision, selection: savedSelection()))
    }
#endif

    static func revokeDemoControl() {
        let defaults = UserDefaults.standard
        guard defaults.string(forKey: demoConsentKey) != nil else { return }
#if VELOX_WORK_FOCUS_NOTICE
        FocusNotificationVault.clear()
        focusAlerts = false
#endif
        store.clearAllSettings()
        defaults.removeObject(forKey: demoConsentKey)
        defaults.removeObject(forKey: demoDeviceKey)
    }

    static func clearStaleDemoSelection(deviceID: String, revision: String?) -> Bool {
        let defaults = UserDefaults.standard
        guard defaults.string(forKey: demoDeviceKey) == deviceID,
              defaults.string(forKey: confirmationKey) != revision,
              store.shield.applicationCategories != nil else { return false }
        store.clearAllSettings()
        return true
    }

    static func apply(_ command: WorkFocusCommand, deviceID: String, revision: String?) -> Bool {
        let defaults = UserDefaults.standard
        guard approved, defaults.string(forKey: demoDeviceKey) == deviceID,
              defaults.string(forKey: demoConsentKey) == command.consent else { return false }
        apply(command, selection: savedSelection(), confirmedRevision: defaults.string(forKey: confirmationKey), revision: revision)
        return true
    }

    static func apply(_ command: WorkFocusCommand, selection: FamilyActivitySelection, confirmedRevision: String?, revision: String?) {
        if command.enabled {
            if let revision, command.revision == revision, confirmedRevision == revision, isValid(selection) {
                store.shield.applicationCategories = .all(except: selection.applicationTokens)
            }
        } else {
            store.clearAllSettings()
        }
    }
}
#endif
