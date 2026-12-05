#if VELOX_WORK_FOCUS_NOTICE
import FamilyControls
import SwiftUI
import UserNotifications

struct ManagementPermissionOffer: Identifiable {
    let id: String
    let needsAppAccess: Bool
    let alertsAllowed: Bool

    @MainActor static func pending(for deviceID: String) async -> Self? {
        let notices = await UNUserNotificationCenter.current().notificationSettings()
        let snapshot = WorkFocusSettings.consoleAppSnapshot
        let needsAppAccess = snapshot?.deviceID != deviceID || snapshot?.fleetAppControlAllowed != true
        guard needsAppAccess || notices.authorizationStatus == .notDetermined else { return nil }
        return .init(id: deviceID, needsAppAccess: needsAppAccess, alertsAllowed: notices.alertSetting == .enabled)
    }
}

struct ManagementSetupView: View {
    let model: AgentModel
    let offer: ManagementPermissionOffer
    @Environment(\.accessibilityReduceMotion) private var reduced
    @Environment(\.dismiss) private var dismiss
    @State private var requesting = false
    @State private var finishedWithoutAlerts = false
    @State private var failure: String?

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                SignalCard(emblem: .managed, title: "Set up work app access",
                           description: "Allow your organization to block selected apps on this iPhone and choose which apps stay available during Lockdown Mode.")
                Tile {
                    VStack(alignment: .leading, spacing: 14) {
                        permission("Screen Time", detail: "Applies your organization’s app rules. Screen Time app selections stay on this iPhone.",
                                   icon: "hourglass", granted: !offer.needsAppAccess || finishedWithoutAlerts)
                        Divider()
                        permission("Notifications", detail: "Receives changes while MDM is in the background.",
                                   icon: "bell", granted: offer.alertsAllowed)
                    }
                }
                if let failure {
                    InlineError(text: failure)
                        .transition(reduced ? .identity : .opacity.combined(with: .offset(y: 8)))
                }
                if finishedWithoutAlerts {
                    Text("App access is ready. You can allow MDM notifications in Settings to receive Headwind changes while MDM is in the background.")
                        .font(.subheadline)
                        .foregroundStyle(Palette.secondary)
                        .transition(reduced ? .identity : .opacity.combined(with: .offset(y: 8)))
                }
                Button {
                    if finishedWithoutAlerts { dismiss() } else { requesting = true }
                } label: {
                    PrimaryLabel(text: requesting ? "Checking permissions" : "Continue",
                                 icon: "arrow.right", busy: requesting)
                }
                .buttonStyle(TouchStyle())
                .disabled(requesting)
                .accessibilityIdentifier("management-permissions-continue")
                if !finishedWithoutAlerts {
                    Button("Not now") { dismiss() }
                        .frame(maxWidth: .infinity, minHeight: 44)
                        .buttonStyle(TouchStyle())
                        .disabled(requesting)
                        .accessibilityIdentifier("management-permissions-skip")
                }
            }
            .modifier(IntroReveal())
            .frame(maxWidth: 540)
            .padding(22)
            .frame(maxWidth: .infinity)
        }
        .background(Palette.canvas)
        .presentationDragIndicator(.visible)
        .interactiveDismissDisabled(requesting)
        .animation(reduced ? nil : .spring(response: 0.4, dampingFraction: 0.83), value: failure)
        .animation(reduced ? nil : .spring(response: 0.4, dampingFraction: 0.83), value: finishedWithoutAlerts)
        .task(id: requesting) {
            if requesting { await requestPermissions() }
        }
    }

    private func permission(_ title: String, detail: String, icon: String, granted: Bool) -> some View {
        HStack(alignment: .top, spacing: 12) {
            TileIcon(name: granted ? "checkmark" : icon)
                .contentTransition(.symbolEffect(.replace))
            VStack(alignment: .leading, spacing: 4) {
                Text(title).font(.headline).foregroundStyle(Palette.ink)
                Text(detail).font(.subheadline).foregroundStyle(Palette.secondary)
            }
        }
        .accessibilityElement(children: .combine)
        .accessibilityValue(granted ? "Allowed" : "")
    }

    private func requestPermissions() async {
        defer { requesting = false }
        guard let session = model.session, model.managementSetupDeviceID == offer.id else { return }
        failure = nil
        if offer.needsAppAccess {
            do {
                if !WorkFocusSettings.dataAccess {
                    try await AuthorizationCenter.shared.requestAuthorization(for: .individual)
                }
                try Task.checkCancellation()
                guard WorkFocusSettings.dataAccess else {
                    failure = "Headwind needs Screen Time app and website access to manage the app list."
                    return
                }
                let apps = try await WorkFocusSettings.installedApps()
                guard !Task.isCancelled, model.session == session, model.managementSetupDeviceID == offer.id else { return }
                guard WorkFocusSettings.enableConsoleApps(session: session, deviceID: offer.id, apps: apps, allowFleetPolicies: true) else {
                    failure = "Couldn’t save Screen Time access. Try again."
                    return
                }
            } catch is CancellationError {
                return
            } catch {
                failure = "Couldn’t get Screen Time access. You can try again or finish setup later."
                return
            }
        }

        let center = UNUserNotificationCenter.current()
        let notices = await center.notificationSettings()
        guard !Task.isCancelled, model.session == session, model.managementSetupDeviceID == offer.id else { return }
        if notices.authorizationStatus == .notDetermined {
            _ = try? await center.requestAuthorization(options: [.alert])
        }
        let updated = await center.notificationSettings()
        guard !Task.isCancelled, model.session == session, model.managementSetupDeviceID == offer.id else { return }
        await model.refresh(showError: false, showProgress: false)
        guard !Task.isCancelled else { return }
        if updated.authorizationStatus == .authorized && updated.alertSetting == .enabled {
            dismiss()
        } else {
            finishedWithoutAlerts = true
        }
    }
}
#endif
