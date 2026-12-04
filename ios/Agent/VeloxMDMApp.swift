import BackgroundTasks
import SwiftUI
import UIKit

#if VELOX_WORK_FOCUS
@MainActor
final class WorkFocusPushDelegate: NSObject, UIApplicationDelegate {
    let model = AgentModel()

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
