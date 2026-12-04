import SwiftUI
import UIKit

struct OverviewView: View {
    let model: AgentModel
    let device: DeviceStatus
    var openWorkFocus: (() -> Void)?
    @Environment(\.openURL) private var openURL
    @Environment(\.accessibilityReduceMotion) private var reduced

    var body: some View {
        VStack(alignment: .leading, spacing: 17) {
            SignalCard(emblem: .managed, title: device.isAgentOnly ? "Connected" :
                        device.isWorkEnrollment ? "Work account enrolled" : "Device enrolled",
                       description: device.isAgentOnly ? "Work links and messages sync with your organization." :
                        device.isWorkEnrollment ? "Your organization manages your work apps and data." :
                        "Your organization manages this device.")
            SectionTitle(title: "Device status")
            Tile {
                VStack(spacing: 14) {
                    if device.isAgentOnly {
                        fact("Work access", icon: device.workAccessEnabled ? "lock.open" : "lock",
                             value: device.workAccessEnabled ? "Allowed" : "Paused by IT")
                    } else {
                        fact("Enrollment", icon: "building.2", value: device.isWorkEnrollment
                             ? "Work enrollment"
                             : label(for: device.supervised, yes: "Supervised", no: "Device enrollment"))
                    }
                    if !device.isWorkEnrollment && !device.isAgentOnly {
                        Divider().overlay(Palette.line)
                        fact("Passcode", icon: "lock", value: label(for: device.passcode, yes: "Set", no: "Missing"))
                    }
                    if let compliance = device.passcodeCompliant {
                        Divider().overlay(Palette.line)
                        fact("Passcode compliance", icon: "checkmark.seal", value: compliance ? "Compliant" : "Action required")
                    }
                    if !device.isAgentOnly {
                        Divider().overlay(Palette.line)
                        fact("Profiles", icon: "doc.on.doc", value: device.profileCount.map(String.init) ?? "Awaiting report")
                    }
                    if let model = device.model {
                        Divider().overlay(Palette.line)
                        fact("Model", icon: "iphone.gen3", value: model)
                    }
                    if let version = device.osVersion {
                        Divider().overlay(Palette.line)
                        fact("System version", icon: "gearshape", value: version)
                    }
                    if let lastCheckIn = device.lastCheckIn {
                        Divider().overlay(Palette.line)
                        fact("MDM check-in", icon: "arrow.trianglehead.clockwise.rotate.90",
                             value: lastCheckIn.formatted(date: .abbreviated, time: .shortened))
                    }
                }
            }
            if device.canShareLocation == true {
                LocationShareTile(model: model, lastShared: device.lastLocationShare)
            }
            if (device.workAccessEnabled && !device.resources.isEmpty) || device.support != nil {
                SectionTitle(title: "Resources")
                if device.workAccessEnabled {
                    ForEach(device.resources, id: \.id) { resource in
                        resourceTile(resource, icon: "doc.text")
                    }
                }
                if let support = device.support {
                    resourceTile(support, icon: "headset", requiresWorkAccess: false)
                }
            }
            if let openWorkFocus {
                Button(action: openWorkFocus) {
                    Tile {
                        HStack(spacing: 13) {
                            TileIcon(name: "lock.shield")
                            Text("Lockdown Mode").font(.headline).foregroundStyle(Palette.ink)
                            Spacer(minLength: 6)
                            Image(systemName: "chevron.up").font(.footnote.weight(.semibold))
                                .foregroundStyle(Palette.green).accessibilityHidden(true)
                        }
                    }
                }
                .buttonStyle(TouchStyle())
                .accessibilityIdentifier("work-focus-device")
            }
        }
        .animation(reduced ? nil : .spring(response: 0.4, dampingFraction: 0.88), value: device.workAccessEnabled)
    }

    private func label(for field: Bool?, yes: String, no: String) -> String {
        guard let field else { return "Awaiting report" }
        return field ? yes : no
    }

    private func fact(_ title: String, icon: String, value: String) -> some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 10) {
                Label(title, systemImage: icon)
                Spacer(minLength: 8)
                Text(value).fontWeight(.medium).multilineTextAlignment(.trailing)
            }
            VStack(alignment: .leading, spacing: 4) {
                Label(title, systemImage: icon)
                Text(value).fontWeight(.medium)
            }
        }
        .font(.subheadline)
        .foregroundStyle(Palette.ink)
        .accessibilityElement(children: .combine)
    }

    private func resourceTile(_ resource: ResourceLink, icon: String, requiresWorkAccess: Bool = true) -> some View {
        Button {
            if resource.url.scheme == "https", !requiresWorkAccess || model.status?.workAccessEnabled == true {
                openURL(resource.url)
            }
        } label: {
            Tile {
                HStack(spacing: 13) {
                    TileIcon(name: icon)
                    VStack(alignment: .leading, spacing: 3) {
                        Text(resource.title).font(.headline).foregroundStyle(Palette.ink)
                        if let subtitle = resource.subtitle {
                            Text(subtitle).font(.subheadline).foregroundStyle(Palette.secondary)
                        }
                    }
                    Spacer(minLength: 5)
                    Image(systemName: "arrow.up.right").font(.subheadline.weight(.semibold))
                        .foregroundStyle(Palette.green).accessibilityHidden(true)
                }
            }
        }
        .buttonStyle(TouchStyle())
    }
}

struct CatalogView: View {
    let model: AgentModel
    let device: DeviceStatus
    @Environment(\.openURL) private var openURL
    @Environment(\.accessibilityReduceMotion) private var reduced
    @State private var failure: String?

    private var assignedApps: [WorkApp] { device.assignedWorkApps ?? [] }

    var body: some View {
        VStack(alignment: .leading, spacing: 13) {
            if assignedApps.isEmpty {
                SectionTitle(title: device.isAgentOnly ? "Work links" : "Work apps")
            } else {
                AssignedWorkAppsView(apps: assignedApps)
            }
            if let failure { InlineError(text: failure) }
            if let policy = device.workApps {
                Text(policyMessage(policy))
                    .font(.subheadline).foregroundStyle(Palette.secondary)
                    .contentTransition(.opacity)
                ForEach(policy.apps) { app in
                    Tile {
                        HStack(spacing: 12) {
                            Label(app.name, systemImage: "app.dashed").font(.headline)
                            Spacer(minLength: 5)
                            if let assignment = device.catalog.first(where: { $0.bundleID == app.id }) {
                                action(assignment)
                            } else if let url = app.openURL, url.scheme == "https" {
                                Button("Open") { openURL(url) }.buttonStyle(PillStyle())
                            }
                        }
                        .foregroundStyle(Palette.ink)
                    }
                    .transition(reduced ? .identity : .opacity.combined(with: .offset(y: 10)))
                }
            }
            Group {
                if device.isAgentOnly && !device.workAccessEnabled {
                    EmptyTile(icon: "lock.shield", title: "Work access paused by IT",
                              description: "Your work links will return when IT restores access.")
                } else if device.isAgentOnly || device.workApps == nil {
                    if device.catalog.isEmpty && assignedApps.isEmpty {
                        EmptyTile(icon: "square.grid.2x2",
                                  title: device.isAgentOnly ? "No work links assigned" : "No apps assigned",
                                  description: "Assignments from your organization will appear here.")
                    }
                    ForEach(device.catalog) { app in
                        Tile {
                            ViewThatFits(in: .horizontal) {
                                HStack(spacing: 12) {
                                    appInfo(app)
                                    Spacer(minLength: 5)
                                    action(app)
                                }
                                VStack(alignment: .leading, spacing: 12) {
                                    appInfo(app)
                                    action(app)
                                }
                            }
                        }
                    }
                }
            }
            .transition(reduced ? .identity : .opacity.combined(with: .offset(y: 10)))
        }
        .animation(reduced ? nil : .spring(response: 0.35, dampingFraction: 0.85), value: model.installRequests)
        .animation(reduced ? nil : .spring(response: 0.42, dampingFraction: 0.85), value: device.workAccessEnabled)
        .animation(reduced ? nil : .spring(response: 0.42, dampingFraction: 0.85), value: device.workApps?.apps)
        .animation(reduced ? nil : .spring(response: 0.44, dampingFraction: 0.84), value: assignedApps)
        .animation(reduced ? nil : .easeInOut(duration: 0.22), value: device.workApps?.state)
    }

    private func policyMessage(_ policy: WorkAppsPolicy) -> String {
        switch policy.state {
        case "active": "App restrictions active. Only work apps and essential system apps are available."
        case "off": "App restrictions are off."
        case "rejected": "iOS couldn’t apply the latest policy."
        default: policy.restricted ? "Waiting for iOS to apply the work app restriction." :
            "Waiting for iOS to remove the work app restriction."
        }
    }

    private func appInfo(_ app: CatalogApp) -> some View {
        HStack(spacing: 12) {
            TileIcon(name: "app.dashed")
            VStack(alignment: .leading, spacing: 3) {
                Text(app.name).font(.headline).foregroundStyle(Palette.ink)
                if let subtitle = app.subtitle {
                    Text(subtitle).font(.subheadline).foregroundStyle(Palette.secondary)
                }
                if !device.isAgentOnly {
                    Text(app.statusLabel).font(.footnote.weight(.medium)).foregroundStyle(Palette.green)
                }
            }
        }
    }

    @ViewBuilder private func action(_ app: CatalogApp) -> some View {
        if app.isManaged || device.isAgentOnly {
            if let url = app.openURL, url.scheme == "https" {
                Button("Open") {
                    if model.status?.workAccessEnabled == true { openURL(url) }
                }.buttonStyle(PillStyle())
            }
        } else if model.installRequests.contains(app.id) || app.isProcessing {
            Text(model.installRequests.contains(app.id) ? "Requesting" : app.statusLabel)
                .font(.footnote.weight(.semibold)).foregroundStyle(Palette.green)
                .contentTransition(.opacity)
        } else {
            Button("Install") {
                Task {
                    failure = nil
                    do {
                        try await model.install(app)
                        await model.refresh(showError: false)
                    } catch {
                        failure = error.localizedDescription
                    }
                }
            }
            .buttonStyle(PillStyle())
            .accessibilityLabel("Install \(app.name)")
        }
    }
}

private struct AssignedWorkAppsView: View {
    let apps: [WorkApp]
    @Environment(\.dynamicTypeSize) private var textSize
    @Environment(\.accessibilityReduceMotion) private var reduced
    @State private var failedApp: WorkApp?

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                Text("Work apps").font(.title2.weight(.semibold)).accessibilityAddTraits(.isHeader)
                Spacer()
                Text("\(apps.count) apps")
                    .font(.subheadline.monospacedDigit())
                    .foregroundStyle(Palette.secondary)
                    .contentTransition(reduced ? .identity : .numericText())
            }
            LazyVGrid(columns: [GridItem(.adaptive(minimum: textSize.isAccessibilitySize ? 144 : 75), spacing: 9)],
                      alignment: .leading, spacing: 12) {
                ForEach(apps) { app in
                    Group {
                        if let target = launchTarget(app) {
                            Button {
                                let options: [UIApplication.OpenExternalURLOptionsKey: Any] =
                                    target.scheme == "https" ? [.universalLinksOnly: true] : [:]
                                UIApplication.shared.open(target, options: options) { opened in
                                    if !opened { failedApp = app }
                                }
                            } label: { appIcon(app) }
                            .buttonStyle(TouchStyle())
                            .accessibilityLabel("Open \(app.name)")
                        } else {
                            appIcon(app)
                        }
                    }
                    .transition(reduced ? .identity : .opacity.combined(with: .offset(y: 6)))
                    .accessibilityIdentifier("assigned-work-app-\(app.id)")
                }
            }
        }
        .foregroundStyle(Palette.ink)
        .alert("Direct launch unavailable", isPresented: Binding(
            get: { failedApp != nil }, set: { if !$0 { failedApp = nil } }
        ), presenting: failedApp) { _ in
            Button("OK", role: .cancel) {}
        } message: { app in
            Text("Open \(app.name) from the Home Screen.")
        }
    }

    private func appIcon(_ app: WorkApp) -> some View {
        VStack(spacing: 6) {
            if let icon = UIImage(named: "work-app-" + app.id.lowercased()) {
                Image(uiImage: icon)
                    .resizable().scaledToFit()
                    .frame(width: 53, height: 53)
                    .clipShape(RoundedRectangle(cornerRadius: 13))
                    .accessibilityHidden(true)
            } else {
                TileIcon(name: "app")
                    .frame(height: 53)
            }
            Text(app.name)
                .font(.footnote.weight(.medium))
                .multilineTextAlignment(.center)
        }
        .frame(maxWidth: .infinity, minHeight: 81, alignment: .top)
        .contentShape(Rectangle())
    }

    private static let appLinks = [
        "com.apple.mobilecal": "calshow://",
        "com.apple.documentsapp": "shareddocuments://",
        "com.apple.mobilemail": "message://",
        "com.apple.mobilenotes": "mobilenotes://",
        "com.apple.reminders": "x-apple-reminderkit://",
        "com.apple.shortcuts": "shortcuts://",
    ]

    private func launchTarget(_ app: WorkApp) -> URL? {
        if let link = Self.appLinks[app.id.lowercased()] { return URL(string: link) }
        return app.openURL?.scheme == "https" ? app.openURL : nil
    }
}

struct PillStyle: ButtonStyle {
    @Environment(\.accessibilityReduceMotion) private var reduced

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.subheadline.weight(.semibold))
            .padding(.horizontal, 13)
            .frame(minHeight: 44)
            .foregroundStyle(Palette.green)
            .background(Palette.mint, in: Capsule())
            .scaleEffect(configuration.isPressed && !reduced ? 0.94 : 1)
            .opacity(configuration.isPressed ? 0.72 : 1)
            .animation(reduced ? nil : .spring(response: 0.25, dampingFraction: 0.7), value: configuration.isPressed)
    }
}

struct EmptyTile: View {
    let icon: String
    let title: String
    let description: String

    var body: some View {
        Tile {
            VStack(alignment: .leading, spacing: 8) {
                TileIcon(name: icon)
                Text(title).font(.headline).foregroundStyle(Palette.ink)
                Text(description).font(.subheadline).foregroundStyle(Palette.secondary)
            }
        }
    }
}

struct InboxView: View {
    let messages: [Message]
    @Binding var selection: Message?

    var body: some View {
        VStack(alignment: .leading, spacing: 13) {
            SectionTitle(title: "Inbox", detail: "Messages from your IT team.")
            if messages.isEmpty {
                EmptyTile(icon: "tray", title: "You’re all caught up",
                          description: "New messages will appear here.")
            }
            ForEach(messages) { message in
                Button {
                    selection = message
                } label: {
                    Tile {
                        HStack(alignment: .top, spacing: 12) {
                            TileIcon(name: message.readAt == nil ? "envelope.badge" : "envelope.open")
                            VStack(alignment: .leading, spacing: 5) {
                                Text(message.title).font(.headline).foregroundStyle(Palette.ink)
                                Text(message.body).font(.subheadline).foregroundStyle(Palette.secondary).lineLimit(2)
                                Text(message.created, style: .date).font(.footnote).foregroundStyle(Palette.secondary)
                            }
                            Spacer(minLength: 4)
                            Image(systemName: "chevron.right").font(.footnote.weight(.semibold))
                                .foregroundStyle(Palette.green).accessibilityHidden(true)
                        }
                    }
                }
                .buttonStyle(TouchStyle())
                .accessibilityValue(message.readAt == nil ? "Unread" : "Read")
            }
        }
    }
}

struct MessageView: View {
    let model: AgentModel
    let original: Message
    @Environment(\.dismiss) private var dismiss
    @Environment(\.accessibilityReduceMotion) private var reduced
    @State private var draft = ""
    @State private var draftID = UUID()
    @State private var sending = false
    @State private var failure: String?

    private var message: Message { model.status?.inbox.first(where: { $0.id == original.id }) ?? original }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 15) {
                    SectionTitle(title: message.title,
                                 detail: message.created.formatted(date: .abbreviated, time: .shortened))
                    Tile { Text(message.body).font(.body).foregroundStyle(Palette.ink).textSelection(.enabled) }
                    ForEach(message.replies) { reply in
                        Tile {
                            VStack(alignment: .leading, spacing: 6) {
                                Text("Your reply").font(.caption.weight(.semibold)).foregroundStyle(Palette.green)
                                Text(reply.body).foregroundStyle(Palette.ink)
                                Text(reply.created, style: .relative).font(.caption).foregroundStyle(Palette.secondary)
                            }
                        }
                        .transition(reduced ? .identity : .opacity.combined(with: .offset(y: 8)))
                    }
                    TextField("Write a reply", text: $draft, axis: .vertical)
                        .accessibilityIdentifier("reply-draft")
                        .lineLimit(2...7)
                        .padding(14)
                        .background(Palette.surface, in: RoundedRectangle(cornerRadius: 15))
                        .overlay(RoundedRectangle(cornerRadius: 15).strokeBorder(Palette.line))
                        .disabled(sending)
                        .onChange(of: draft) { _, _ in draftID = UUID() }
                    Button {
                        Task { await sendReply() }
                    } label: {
                        PrimaryLabel(text: sending ? "Sending" : "Send reply", icon: "arrow.up", busy: sending)
                    }
                    .buttonStyle(TouchStyle())
                    .disabled(sending || draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || draft.count > 4_000)
                    if let failure { InlineError(text: failure) }
                }
                .padding(21)
                .frame(maxWidth: 650)
                .frame(maxWidth: .infinity)
            }
            .scrollDismissesKeyboard(.interactively)
            .background(Palette.canvas.ignoresSafeArea())
            .navigationTitle("Message")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } }
            }
            .task {
                do { try await model.markRead(message) }
                catch is CancellationError {}
                catch { failure = error.localizedDescription }
            }
            .animation(reduced ? nil : .spring(response: 0.42, dampingFraction: 0.82), value: message.replies.count)
        }
    }

    private func sendReply() async {
        guard !sending else { return }
        sending = true
        failure = nil
        defer { sending = false }
        do {
            try await model.reply(draft, message: message, requestID: draftID)
            draft = ""
        } catch {
            failure = error.localizedDescription
        }
    }
}
