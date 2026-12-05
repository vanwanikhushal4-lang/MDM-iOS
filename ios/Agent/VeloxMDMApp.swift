import BackgroundTasks
import SwiftUI
import UIKit

#if VELOX_WORK_FOCUS
@MainActor
final class WorkFocusPushDelegate: NSObject, UIApplicationDelegate {
    let model = AgentModel()
    private var permissionCheck: Task<Void, Never>?
    private var backgroundCheck = UIBackgroundTaskIdentifier.invalid

    func application(_ application: UIApplication,
                     didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        application.registerForRemoteNotifications()
        return true
    }

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken data: Data) {
        let token = data.map { String(format: "%02x", $0) }.joined()
        guard token != WorkFocusSettings.appPushToken else { return }
        WorkFocusSettings.appPushToken = token
        Task { await model.refresh(showError: false, showProgress: false) }
    }

    func application(_ application: UIApplication,
                     didReceiveRemoteNotification userInfo: [AnyHashable: Any]) async -> UIBackgroundFetchResult {
        guard userInfo["velox"] as? String == "work-focus" else { return .noData }
        let update = model.workFocusDemoUpdate
        await model.refresh(showError: false, showProgress: false)
        return model.workFocusDemoUpdate == update ? .noData : .newData
    }

    func watchPermissionWhileBackgrounded() {
        let application = UIApplication.shared
        guard permissionCheck == nil, WorkFocusSettings.hasConsoleConsent || WorkFocusSettings.lostConsolePermission else { return }
        backgroundCheck = application.beginBackgroundTask(withName: "Report Screen Time access") { [weak self] in
            Task { @MainActor in self?.finishPermissionCheck(application) }
        }
        guard backgroundCheck != .invalid else { return }
        permissionCheck = Task {
            defer { finishPermissionCheck(application) }
            for attempt in 0..<20 {
                guard !Task.isCancelled, application.applicationState == .background else { return }
                if WorkFocusSettings.hasConsoleConsent, WorkFocusSettings.permissionMissing {
                    await model.refresh(showError: false, showProgress: false)
                }
#if VELOX_WORK_FOCUS_NOTICE
                if attempt.isMultiple(of: 4), WorkFocusSettings.lostConsolePermission, WorkFocusSettings.dataAccess {
                    await model.refresh(showError: false, showProgress: false)
                } else if attempt.isMultiple(of: 4), await WorkFocusSettings.permissionDeniedBySystem(),
                   !Task.isCancelled, model.noteWorkFocusPermissionLoss(confirmed: true) {
                    await model.refresh(showError: false, showProgress: false)
                }
#endif
                do {
                    try await Task.sleep(for: .seconds(1))
                } catch { return }
            }
        }
    }

    private func finishPermissionCheck(_ application: UIApplication) {
        permissionCheck?.cancel()
        permissionCheck = nil
        if backgroundCheck != .invalid {
            application.endBackgroundTask(backgroundCheck)
            backgroundCheck = .invalid
        }
    }
}
#endif

@main
struct VeloxMDMApp: App {
    @Environment(\.scenePhase) private var scene
#if VELOX_WORK_FOCUS
    @UIApplicationDelegateAdaptor(WorkFocusPushDelegate.self) private var pushDelegate
    private var model: AgentModel { pushDelegate.model }
#else
    @State private var model = AgentModel()
#endif

    var body: some Scene {
        WindowGroup {
            RootView(model: model)
#if VELOX_WORK_FOCUS
                .onChange(of: scene) { _, phase in
                    if phase == .background { pushDelegate.watchPermissionWhileBackgrounded() }
                }
#endif
                .task(id: scene) {
                    guard scene == .active else { return }
                    await model.syncWhileActive()
                }
        }
        .backgroundTask(.appRefresh(AgentModel.refreshIdentifier)) {
            if await model.session != nil { await AgentModel.scheduleRefresh() }
            await model.refresh(showError: false, showProgress: false)
        }
    }
}
