import BackgroundTasks
import Foundation
import Observation
#if VELOX_WORK_FOCUS_NOTICE
import UserNotifications
#endif

@MainActor @Observable
final class AgentModel {
    private(set) var session: Session?
    private(set) var status: DeviceStatus?
    private(set) var spinning = false
    private(set) var profileOpened = false
    private(set) var installRequests: Set<String> = []
#if VELOX_WORK_FOCUS
    private(set) var workFocusDemoUpdate = 0
    private(set) var workFocusPermissionLossCount = 0
#endif
#if VELOX_WORK_FOCUS_NOTICE
    private(set) var workFocusPermissionRecoveryCount = 0
#endif
    private var managedSession = false
    private var updateSequence = 0
    private var acceptedUpdate = 0
    private var refreshing = false
    var error: String?

    private let client = AgentClient()
    static let refreshIdentifier = "com.velox.mdm.agent.refresh"

    init() {
#if VELOX_WORK_FOCUS
        WorkFocusSettings.clearFormerLocalLockdown()
#endif
        session = SessionVault.load()
        if let managed = Session.managedConfiguration() {
            managedSession = true
            session = managed
        }
    }

    var isManagedConfiguration: Bool { managedSession }

#if VELOX_WORK_FOCUS_NOTICE
    var managementSetupDeviceID: String? {
        guard #available(iOS 26.4, *), session != nil,
              let status, status.enrollment == .enrolled, status.workFocusDemoAvailable == true else { return nil }
        return status.deviceID
    }
#endif

    func adoptManagedConfiguration() {
        let managed = Session.managedConfiguration()
        if managed == session { return }
        if let managed {
            if !managedSession { try? SessionVault.clear() }
            managedSession = true
            session = managed
        } else if managedSession {
            managedSession = false
            session = SessionVault.load()
        } else {
            return
        }
#if VELOX_WORK_FOCUS
        WorkFocusSettings.revokeDemoControl()
        workFocusDemoUpdate += 1
#endif
        status = nil
        installRequests = []
        error = nil
    }

    func enroll(_ address: String) async {
        guard session == nil, !spinning else { return }
        spinning = true
        error = nil
        defer { spinning = false }
        do {
            let invite = try Invite(address)
            let receipt = try await client.enroll(invite)
            guard session == nil else { throw AgentError.sessionChanged }
            let connection = Session(server: invite.server, token: receipt.token, profileURL: receipt.profileURL)
            try SessionVault.save(connection)
            session = connection
            status = receipt.status
            profileOpened = false
            Self.scheduleRefresh()
        } catch is CancellationError {
        } catch {
            self.error = error.localizedDescription
        }
    }

    func refresh(showError: Bool = true, showProgress: Bool = true) async {
        adoptManagedConfiguration()
        guard let session, !spinning, !refreshing else { return }
        refreshing = true
        spinning = showProgress
        updateSequence += 1
        let sequence = updateSequence
        defer {
            spinning = false
            refreshing = false
        }
        do {
#if VELOX_WORK_FOCUS_NOTICE
            let notices = await UNUserNotificationCenter.current().notificationSettings()
            try Task.checkCancellation()
            guard self.session == session else { return }
#endif
#if VELOX_WORK_FOCUS
            noteWorkFocusPermissionLoss()
#endif
#if VELOX_WORK_FOCUS_NOTICE
            WorkFocusSettings.focusAlerts = WorkFocusSettings.prepareNotifications(session: session,
                alertsAllowed: notices.authorizationStatus == .authorized && notices.alertSetting == .enabled)
#endif
            var next = try await client.checkIn(session, report: DeviceReport.current())
            try Task.checkCancellation()
            guard self.session == session, sequence >= acceptedUpdate else { return }
            acceptedUpdate = sequence
            status = next
            error = nil
#if VELOX_WORK_FOCUS_NOTICE
            if next.workFocusDemoAvailable == true, WorkFocusSettings.lostConsolePermission, WorkFocusSettings.dataAccess,
               let apps = try? await WorkFocusSettings.installedApps() {
                try Task.checkCancellation()
                guard self.session == session, sequence >= acceptedUpdate else { return }
                if WorkFocusSettings.lostConsolePermission,
                   WorkFocusSettings.enableConsoleApps(session: session, deviceID: next.deviceID, apps: apps) {
                    WorkFocusSettings.focusAlerts = WorkFocusSettings.prepareNotifications(session: session,
                        alertsAllowed: notices.authorizationStatus == .authorized && notices.alertSetting == .enabled)
                    workFocusPermissionRecoveryCount += 1
                    workFocusDemoUpdate += 1
                    next = try await client.checkIn(session, report: DeviceReport.current())
                    try Task.checkCancellation()
                    guard self.session == session, sequence >= acceptedUpdate else { return }
                    status = next
                }
            }
#endif
#if VELOX_WORK_FOCUS
            if next.workFocusDemoAvailable != true {
                if WorkFocusSettings.hasConsoleConsent {
                    WorkFocusSettings.revokeDemoControl()
                    workFocusDemoUpdate += 1
                }
            } else if WorkFocusSettings.permissionMissing {
                noteWorkFocusPermissionLoss()
            } else {
#if VELOX_WORK_FOCUS_NOTICE
                if let policy = next.fleetPolicy, let revision = await WorkFocusSettings.applyFleetPolicy(policy, deviceID: next.deviceID) {
                    guard self.session == session, sequence >= acceptedUpdate else { return }
                    _ = try await client.checkIn(session, report: .current(fleetRevision: revision))
                    workFocusDemoUpdate += 1
                }
                let usesConsoleApps = WorkFocusSettings.consoleAppSnapshot != nil
#else
                let usesConsoleApps = false
#endif
                if !usesConsoleApps && WorkFocusSettings.clearStaleDemoSelection(deviceID: next.deviceID, revision: next.workAppRevision) {
                    workFocusDemoUpdate += 1
                }
                if let command = next.workFocusCommand,
                   WorkFocusSettings.apply(command, status: next) {
                    workFocusDemoUpdate += 1
                    let report = DeviceReport.current(workFocusCommandID: command.id)
                    _ = try await client.checkIn(session, report: report)
                    try Task.checkCancellation()
                    guard self.session == session, sequence >= acceptedUpdate else { return }
                }
            }
#endif
            if next.enrollment != .pending, session.profileURL != nil {
                var updated = session
                updated.profileURL = nil
                try SessionVault.save(updated)
                self.session = updated
            }
            if next.isConnected { Self.scheduleRefresh() }
            if next.enrollment == .paired, let workAccess = next.workAccess, workAccess.state == "queued" {
                try await client.acknowledge(workAccess, session: session)
            }
        } catch is CancellationError {
        } catch {
            guard self.session == session else { return }
            if showError || status == nil { self.error = error.localizedDescription }
        }
    }

#if VELOX_WORK_FOCUS
    @discardableResult
    func noteWorkFocusPermissionLoss(confirmed: Bool = false) -> Bool {
        guard WorkFocusSettings.recordPermissionLoss(confirmed: confirmed) else { return false }
        workFocusPermissionLossCount += 1
        workFocusDemoUpdate += 1
        return true
    }
#endif

    func syncWhileActive() async {
#if VELOX_WORK_FOCUS_NOTICE
        adoptManagedConfiguration()
        await WorkFocusSettings.refreshConsoleApps()
#endif
        while !Task.isCancelled {
            adoptManagedConfiguration()
            if status?.enrollment != .retired {
                await refresh(showError: false, showProgress: false)
            }
            do {
#if VELOX_WORK_FOCUS
                let quickSync = status?.isAgentOnly == true || status?.workFocusDemoAvailable == true
#else
                let quickSync = status?.isAgentOnly == true
#endif
                try await Task.sleep(for: .seconds(quickSync ? 3 : 15))
            } catch {
                return
            }
        }
    }

    func openedProfile() { profileOpened = true }

    func reset() {
        guard !managedSession else { return }
        do {
            try SessionVault.clear()
#if VELOX_WORK_FOCUS
            WorkFocusSettings.revokeDemoControl()
            workFocusDemoUpdate += 1
#endif
            session = nil
            status = nil
            error = nil
            profileOpened = false
            installRequests = []
            BGTaskScheduler.shared.cancel(taskRequestWithIdentifier: Self.refreshIdentifier)
        } catch {
            self.error = error.localizedDescription
        }
    }

    func markRead(_ message: Message) async throws {
        guard message.readAt == nil else { return }
        try await update { try await self.client.read(message.id, session: $0) }
    }

    func reply(_ text: String, message: Message, requestID: UUID) async throws {
        try await update { try await self.client.reply(text, id: message.id, requestID: requestID, session: $0) }
    }

    func share(_ location: LocationReport) async throws {
        try await update { try await self.client.share(location, session: $0) }
    }

    func install(_ app: CatalogApp) async throws {
        guard let session else { throw AgentError.sessionChanged }
        guard !installRequests.contains(app.id) else { return }
        installRequests.insert(app.id)
        defer { if self.session == session { installRequests.remove(app.id) } }
        try await client.install(app, session: session)
        guard self.session == session else { throw AgentError.sessionChanged }
    }

    private func update(_ request: (Session) async throws -> DeviceStatus) async throws {
        guard let session else { throw AgentError.sessionChanged }
        updateSequence += 1
        let sequence = updateSequence
        let next = try await request(session)
        guard self.session == session else { throw AgentError.sessionChanged }
        if sequence >= acceptedUpdate {
            acceptedUpdate = sequence
            status = next
        }
    }

    static func scheduleRefresh() {
        let request = BGAppRefreshTaskRequest(identifier: refreshIdentifier)
        request.earliestBeginDate = .now.addingTimeInterval(15 * 60)
        try? BGTaskScheduler.shared.submit(request)
    }
}
