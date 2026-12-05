import Foundation
import OSLog
import UserNotifications

final class FocusNotificationService: UNNotificationServiceExtension {
    private let lock = NSLock()
    private var delivery: ((UNNotificationContent) -> Void)?
    private var original: UNNotificationContent?
    private var task: Task<Void, Never>?
    private let log = Logger(subsystem: "com.velox.mdm.agent", category: "focus-notification")

    override func didReceive(_ request: UNNotificationRequest,
                             withContentHandler handler: @escaping (UNNotificationContent) -> Void) {
        guard request.content.userInfo["velox"] as? String == "work-focus-notice" else {
            handler(request.content)
            return
        }
        lock.withLock {
            original = request.content
            delivery = handler
            task = Task { @MainActor [weak self] in
                await self?.applyQueuedFocus()
            }
        }
    }

    override func serviceExtensionTimeWillExpire() {
        finish()
    }

    private func finish(body: String? = nil) {
        let payload = lock.withLock { () -> (((UNNotificationContent) -> Void), UNNotificationContent)? in
            guard let delivery, let original else { return nil }
            self.delivery = nil
            self.original = nil
            task?.cancel()
            task = nil
            return (delivery, original)
        }
        guard let (deliver, original) = payload else { return }
        if let body, let content = original.mutableCopy() as? UNMutableNotificationContent {
            content.body = body
            deliver(content)
        } else {
            deliver(original)
        }
    }

    @MainActor private func applyQueuedFocus() async {
        defer { finish() }
        guard let snapshot = FocusNotificationVault.read() else {
            log.info("No opted-in Lockdown Mode session in the shared keychain.")
            return
        }
        let client = AgentClient()

        func report(_ snapshot: FocusNotificationState, commandID: String? = nil, fleetRevision: String? = nil) -> DeviceReport {
            let deviceReport = DeviceReport.current()
            return .init(model: deviceReport.model, osVersion: deviceReport.osVersion, appVersion: deviceReport.appVersion,
                         battery: deviceReport.battery, workFocus: .init(
                            state: WorkFocusSettings.isApplied(snapshot.selection) ? .active : .off,
                            confirmedRevision: snapshot.revision, demoConsent: snapshot.consent,
                            appliedCommandID: commandID, focusAlerts: true, notificationConfirmed: commandID == nil ? nil : true,
                            consoleApps: snapshot.installedApps == nil ? nil : true, fromNotification: true,
                            fleetPolicies: snapshot.fleetAppControlAllowed == true, fleetRevision: fleetRevision))
        }

        do {
            let status = try await client.checkIn(snapshot.session, report: report(snapshot))
            try Task.checkCancellation()
            guard status.deviceID == snapshot.deviceID else { return }
            if let policy = status.fleetPolicy,
               let revision = await WorkFocusSettings.applyFleetPolicy(policy, deviceID: status.deviceID) {
                _ = try await client.checkIn(snapshot.session, report: report(snapshot, fleetRevision: revision))
                if status.workFocusCommand == nil {
                    finish(body: policy.apps.isEmpty ? "The fleet app restriction was removed." : "Your app policy was updated.")
                    return
                }
            }
            guard let command = status.workFocusCommand,
                  command.consent == snapshot.consent,
                  let current = FocusNotificationVault.read(), current.consent == snapshot.consent,
                  current.session == snapshot.session,
                  current.installedApps != nil || current.revision == snapshot.revision else { return }
            let updated = WorkFocusSettings.apply(command, status: status, snapshot: current)
            let result = report(updated, commandID: command.id)
            _ = try await client.checkIn(snapshot.session, report: result)
            if command.enabled && result.workFocus.state == .active && updated.revision == status.workAppRevision {
                finish(body: "Lockdown Mode is on.")
            } else if !command.enabled && result.workFocus.state == .off {
                finish(body: "Lockdown Mode is off.")
            } else {
                finish(body: "Lockdown Mode couldn’t apply the change. Check the work apps in Velox MDM.")
            }
        } catch is CancellationError {
        } catch {
            log.error("Could not check in for the Lockdown Mode notification: \(error.localizedDescription, privacy: .private)")
        }
    }
}
