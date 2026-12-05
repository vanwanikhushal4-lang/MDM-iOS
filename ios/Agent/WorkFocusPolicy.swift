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
    var consoleApps: Bool? = nil
    var fromNotification: Bool? = nil
    var fleetPolicies: Bool? = nil
    var fleetRevision: String? = nil
}

struct FleetAppPolicy: Codable, Sendable {
    let revision: String
    let apps: [String]
    let consent: String
    let needsReceipt: Bool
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
    private static let permissionLostKey = "work-focus-permission-lost"
    static let maximum = 50
    static let store = ManagedSettingsStore(named: .init("velox-work-focus"))
    static var appPushToken: String?
#if VELOX_WORK_FOCUS_NOTICE
    private static let fleetStore = ManagedSettingsStore(named: .init("mdm-fleet-apps"))
    static var focusAlerts = false

    static func applyFleetPolicy(_ policy: FleetAppPolicy, deviceID: String) async -> String? {
        guard let snapshot = FocusNotificationVault.read(), snapshot.deviceID == deviceID,
              snapshot.consent == policy.consent, snapshot.fleetAppControlAllowed == true, let cached = snapshot.installedApps,
              approved, policy.apps.count <= maximum else { return nil }
        let tokens: Set<ApplicationToken>
        if policy.apps.isEmpty {
            tokens = []
        } else {
            if let installed = try? await installedApps() {
                tokens = Set(policy.apps.compactMap { installed[$0.lowercased()] })
            } else {
                // An extension may only have the inventory the app shared at its last sync.
                let known = Set(policy.apps.compactMap { cached[$0.lowercased()] })
                guard known.count == policy.apps.count else { return nil }
                tokens = known
            }
        }
        guard !Task.isCancelled, approved, FocusNotificationVault.read()?.consent == policy.consent else { return nil }
        let previous = fleetStore.shield.applications ?? []
        if previous != tokens { fleetStore.shield.applications = tokens.isEmpty ? nil : tokens }
        guard (fleetStore.shield.applications ?? []) == tokens else { return nil }
        return policy.needsReceipt || previous != tokens ? policy.revision : nil
    }
#endif

    static var approved: Bool {
        let authorization = AuthorizationCenter.shared.authorizationStatus
        if #available(iOS 26.4, *), authorization == .approvedWithDataAccess { return true }
        return authorization == .approved
    }

    static var hasConsoleConsent: Bool { UserDefaults.standard.string(forKey: demoConsentKey) != nil }
    static var lostConsolePermission: Bool { UserDefaults.standard.bool(forKey: permissionLostKey) }

    static var permissionMissing: Bool {
        if !approved || lostConsolePermission { return true }
#if VELOX_WORK_FOCUS_NOTICE
        if hasConsoleConsent, !dataAccess, FocusNotificationVault.read()?.installedApps != nil { return true }
#endif
        return false
    }

    static func recordPermissionLoss(confirmed: Bool = false) -> Bool {
        guard hasConsoleConsent, confirmed || permissionMissing else { return false }
        revokeDemoControl()
        UserDefaults.standard.set(true, forKey: permissionLostKey)
        return true
    }

#if VELOX_WORK_FOCUS_NOTICE
    static func permissionDeniedBySystem() async -> Bool {
        guard #available(iOS 26.4, *), consoleAppSnapshot != nil else { return false }
        do {
            _ = try await FamilyActivityData.shared.installedApplications
        } catch FamilyControlsError.unauthorized {
            return true
        } catch { }
        return false
    }

    static var dataAccess: Bool {
        if #available(iOS 26.4, *) {
            return AuthorizationCenter.shared.authorizationStatus == .approvedWithDataAccess
        }
        return false
    }

    static func installedApps() async throws -> [String: ApplicationToken] {
        guard #available(iOS 26.4, *), dataAccess else { throw CocoaError(.featureUnsupported) }
        let applications = try await FamilyActivityData.shared.installedApplications
        var tokens: [String: ApplicationToken] = [:]
        for application in applications {
            if let identifier = application.bundleIdentifier, let token = application.token {
                tokens[identifier.lowercased()] = token
            }
        }
        return tokens
    }

    static var consoleAppSnapshot: FocusNotificationState? {
        guard dataAccess, let snapshot = FocusNotificationVault.read(), snapshot.installedApps != nil,
              UserDefaults.standard.string(forKey: demoConsentKey) == snapshot.consent else { return nil }
        return snapshot
    }

    static func enableConsoleApps(session: Session, deviceID: String, apps: [String: ApplicationToken], allowFleetPolicies: Bool = false) -> Bool {
        guard dataAccess, !apps.isEmpty else { return false }
        if var snapshot = consoleAppSnapshot, snapshot.session == session, snapshot.deviceID == deviceID {
            if allowFleetPolicies && snapshot.fleetAppControlAllowed != true {
                snapshot.fleetAppControlAllowed = true
                return FocusNotificationVault.save(snapshot)
            }
            return true
        }
        let consent = UUID().uuidString.lowercased()
        guard FocusNotificationVault.save(.init(session: session, consent: consent, deviceID: deviceID,
            revision: nil, selection: FamilyActivitySelection(includeEntireCategory: false), installedApps: apps, fleetAppControlAllowed: allowFleetPolicies)) else { return false }
        store.clearAllSettings()
        UserDefaults.standard.set(deviceID, forKey: demoDeviceKey)
        UserDefaults.standard.set(consent, forKey: demoConsentKey)
        UserDefaults.standard.removeObject(forKey: permissionLostKey)
        return true
    }

    static func refreshConsoleApps() async {
        guard let snapshot = consoleAppSnapshot,
              let apps = try? await installedApps(), !apps.isEmpty, !Task.isCancelled,
              var current = consoleAppSnapshot, current.consent == snapshot.consent,
              current.session == snapshot.session, current.installedApps != apps else { return }
        current.installedApps = apps
        _ = FocusNotificationVault.save(current)
    }

    static func apply(_ command: WorkFocusCommand, status: DeviceStatus, snapshot: FocusNotificationState) -> FocusNotificationState {
        guard let installedApps = snapshot.installedApps else {
            apply(command, selection: snapshot.selection, confirmedRevision: snapshot.revision, revision: status.workAppRevision)
            return snapshot
        }
        guard command.enabled else {
            store.clearAllSettings()
            return snapshot
        }
        guard let revision = status.workAppRevision, revision == command.revision,
              let workApps = status.assignedWorkApps, (1...maximum).contains(workApps.count) else { return snapshot }
        let tokens = Set(workApps.compactMap { installedApps[$0.id.lowercased()] })
        guard tokens.count == workApps.count else { return snapshot }
        var selection = FamilyActivitySelection(includeEntireCategory: false)
        selection.applicationTokens = tokens
        let updated = FocusNotificationState(session: snapshot.session, consent: snapshot.consent, deviceID: snapshot.deviceID,
            revision: revision, selection: selection, installedApps: installedApps, fleetAppControlAllowed: snapshot.fleetAppControlAllowed)
        guard FocusNotificationVault.save(updated) else { return snapshot }
        store.shield.applicationCategories = .all(except: tokens)
        return updated
    }
#endif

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

    static func report(commandID: String? = nil, fleetRevision: String? = nil) -> WorkFocusReport {
        guard !permissionMissing else {
            return .init(state: .permissionRequired, appPushToken: lostConsolePermission ? appPushToken : nil)
        }
        let consent = UserDefaults.standard.string(forKey: demoConsentKey)
#if VELOX_WORK_FOCUS_NOTICE
        if let snapshot = consoleAppSnapshot {
            return .init(state: isApplied(snapshot.selection) ? .active : .off,
                         confirmedRevision: snapshot.revision, demoConsent: consent, appliedCommandID: commandID,
                         appPushToken: appPushToken, focusAlerts: focusAlerts, consoleApps: true, fleetPolicies: snapshot.fleetAppControlAllowed == true, fleetRevision: fleetRevision)
        }
#endif
        let active = isApplied(savedSelection())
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

    static func clearFormerLocalLockdown() {
        if UserDefaults.standard.string(forKey: demoConsentKey) == nil, store.shield.applicationCategories != nil {
            store.clearAllSettings()
        }
    }

#if VELOX_WORK_FOCUS_NOTICE
    static func prepareNotifications(session: Session, alertsAllowed: Bool) -> Bool {
        let defaults = UserDefaults.standard
        if let snapshot = FocusNotificationVault.read(), snapshot.installedApps != nil {
            guard snapshot.session == session, snapshot.consent == defaults.string(forKey: demoConsentKey) else {
                revokeDemoControl()
                FocusNotificationVault.clear()
                return false
            }
            if recordPermissionLoss() { return false }
            return alertsAllowed
        }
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
        defaults.removeObject(forKey: permissionLostKey)
        guard defaults.string(forKey: demoConsentKey) != nil else { return }
#if VELOX_WORK_FOCUS_NOTICE
        FocusNotificationVault.clear()
        fleetStore.clearAllSettings()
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

    static func apply(_ command: WorkFocusCommand, status: DeviceStatus) -> Bool {
        let defaults = UserDefaults.standard
        guard approved, defaults.string(forKey: demoDeviceKey) == status.deviceID,
              defaults.string(forKey: demoConsentKey) == command.consent else { return false }
#if VELOX_WORK_FOCUS_NOTICE
        if let snapshot = consoleAppSnapshot {
            _ = apply(command, status: status, snapshot: snapshot)
            return true
        }
#endif
        apply(command, selection: savedSelection(), confirmedRevision: defaults.string(forKey: confirmationKey), revision: status.workAppRevision)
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
