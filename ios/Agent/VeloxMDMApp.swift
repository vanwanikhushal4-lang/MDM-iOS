import BackgroundTasks
import SwiftUI

@main
struct VeloxMDMApp: App {
    @Environment(\.scenePhase) private var scene
    @State private var model = AgentModel()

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
