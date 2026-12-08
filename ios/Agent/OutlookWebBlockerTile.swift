import SafariServices
import SwiftUI

struct OutlookWebBlockerTile: View {
    private static let extensionID = "com.velox.mdm.agent.outlook-web-blocker"
    private static let appName = Bundle.main.object(forInfoDictionaryKey: "CFBundleDisplayName") as? String ?? "MDM"

    @Environment(\.accessibilityReduceMotion) private var reduced
    @Environment(\.scenePhase) private var scene
    @State private var status = Status.checking

    var body: some View {
        Tile {
            VStack(alignment: .leading, spacing: 11) {
                HStack(spacing: 12) {
                    TileIcon(name: status.icon)
                        .contentTransition(.symbolEffect(.replace))
                    VStack(alignment: .leading, spacing: 3) {
                        Text("Outlook on the web")
                            .font(.headline)
                            .foregroundStyle(Palette.ink)
                        Text(status.title)
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(status == .on ? Palette.green : Palette.secondary)
                            .contentTransition(.opacity)
                            .accessibilityIdentifier("outlook-web-blocker-status")
                    }
                }

                Text("Blocks Outlook work webmail in Safari on this device. Use the Outlook app for work mail.")
                    .font(.subheadline)
                    .foregroundStyle(Palette.secondary)

                if status == .off || status == .unavailable {
                    Text("In Safari, open the page menu, choose Manage Extensions, and turn on \(Self.appName).")
                        .font(.subheadline)
                        .foregroundStyle(Palette.ink)
                        .transition(reduced ? .identity : .opacity.combined(with: .offset(y: -4)))
                }
            }
        }
        .animation(reduced ? nil : .spring(response: 0.36, dampingFraction: 0.86), value: status)
        .task(id: scene) {
            guard scene == .active else { return }
            do {
                let state = try await SFContentBlockerManager.stateOfContentBlocker(withIdentifier: Self.extensionID)
                guard !Task.isCancelled else { return }
                status = state.isEnabled ? .on : .off
            } catch {
                if !Task.isCancelled { status = .unavailable }
            }
        }
    }

    private enum Status {
        case checking, on, off, unavailable

        var title: String {
            switch self {
            case .checking: "Checking Safari…"
            case .on: "Safari extension on"
            case .off: "Safari extension off"
            case .unavailable: "Safari extension status unavailable"
            }
        }

        var icon: String {
            switch self {
            case .checking, .off: "safari"
            case .on: "checkmark.shield"
            case .unavailable: "questionmark.circle"
            }
        }
    }
}
