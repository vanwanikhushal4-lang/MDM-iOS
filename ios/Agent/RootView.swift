import SwiftUI
import VisionKit

struct RootView: View {
    let model: AgentModel
    @Environment(\.accessibilityReduceMotion) private var reduced
#if VELOX_WORK_FOCUS_NOTICE
    @Environment(\.scenePhase) private var scene
    @State private var managementOffer: ManagementPermissionOffer?
    @State private var offeredManagementSetupFor: String?

    private var managementSetupKey: String? {
        guard scene == .active, let deviceID = model.managementSetupDeviceID else { return nil }
        return "\(deviceID):\(model.workFocusPermissionLossCount):\(model.workFocusPermissionRecoveryCount)"
    }
#endif

    var body: some View {
        ZStack {
            Palette.canvas.ignoresSafeArea()
            Group {
                if model.status?.isConnected == true {
                    WorkspaceView(model: model)
                } else {
                    SetupView(model: model)
                }
            }
            .transition(reduced ? .identity : .opacity.combined(with: .offset(y: 12)))
        }
        .tint(Palette.green)
        .preferredColorScheme(.light)
        .animation(reduced ? nil : .spring(response: 0.48, dampingFraction: 0.85),
                   value: model.status?.isConnected == true)
#if VELOX_WORK_FOCUS_NOTICE
        .task(id: managementSetupKey) {
            guard let key = managementSetupKey, let deviceID = model.managementSetupDeviceID,
                  offeredManagementSetupFor != key else { return }
            let offer = await ManagementPermissionOffer.pending(for: deviceID)
            guard !Task.isCancelled, managementSetupKey == key else { return }
            if offer != nil { offeredManagementSetupFor = key }
            managementOffer = offer
        }
        .onChange(of: model.managementSetupDeviceID) { _, deviceID in
            if managementOffer?.id != deviceID { managementOffer = nil }
        }
        .sheet(item: $managementOffer) { offer in
            ManagementSetupView(model: model, offer: offer)
        }
#endif
    }
}

struct SetupView: View {
    let model: AgentModel
    @Environment(\.openURL) private var openURL
    @Environment(\.accessibilityReduceMotion) private var reduced
    @State private var address = ""
    @State private var confirmReset = false
    @State private var scannerOpen = false
    @FocusState private var editing: Bool

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 20) {
                HStack(spacing: 9) {
                    Image(systemName: "shield.lefthalf.filled")
                        .font(.system(size: 14, weight: .semibold))
                        .foregroundStyle(Palette.leaf)
                        .frame(width: 30, height: 30)
                        .background(Palette.ink, in: RoundedRectangle(cornerRadius: 9))
                        .accessibilityHidden(true)
                    Text("Velox MDM").font(.headline).foregroundStyle(Palette.ink)
                }
                .padding(.bottom, 4)

                if model.status?.enrollment == .retired {
                    SignalCard(emblem: .retired, title: "Device retired",
                               description: "Your organization ended this device’s enrollment.")
                    if !model.isManagedConfiguration { resetButton("Start a new enrollment") }
                } else if let session = model.session {
                    SignalCard(emblem: .pending, title: session.profileURL == nil ? "Connecting to IT" : "Finish setup",
                               description: session.profileURL == nil
                               ? "Checking this device’s enrollment with your organization."
                               : "Install your organization’s management profile in iOS Settings.")
                    if let profile = session.profileURL {
                        Tile {
                            VStack(alignment: .leading, spacing: 14) {
                                Label("Download the profile", systemImage: "arrow.down.circle").font(.headline)
                                Label("Open Settings → General → VPN & Device Management", systemImage: "gear").font(.subheadline)
                                Label("Install the profile, then return here", systemImage: "checkmark.circle").font(.subheadline)
                            }
                            .foregroundStyle(Palette.ink)
                        }
                        Button {
                            openURL(profile) { accepted in
                                if accepted { model.openedProfile() }
                            }
                        } label: {
                            PrimaryLabel(text: model.profileOpened ? "Open profile link again" : "Download profile",
                                         icon: "safari")
                        }
                        .buttonStyle(TouchStyle())
                        .accessibilityIdentifier("download-profile")
                    }
                    Button {
                        Task { await model.refresh() }
                    } label: {
                        Label(model.spinning ? "Checking enrollment" : "Check enrollment",
                              systemImage: "arrow.clockwise")
                            .font(.headline).frame(maxWidth: .infinity, minHeight: 44)
                    }
                    .buttonStyle(TouchStyle())
                    .disabled(model.spinning)
                    .accessibilityIdentifier("check-enrollment")
                    if !model.isManagedConfiguration { resetButton("Use a different enrollment link") }
                } else {
                    SignalCard(emblem: .setup, title: "Set up this device",
                               description: "Connect with your organization to get work apps, messages, and support.")
                    VStack(alignment: .leading, spacing: 9) {
                        Text("Enrollment link")
                            .font(.headline)
                            .foregroundStyle(Palette.ink)
                        TextField("https://…", text: $address, axis: .vertical)
                            .keyboardType(.URL)
                            .textContentType(.URL)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .lineLimit(1...3)
                            .focused($editing)
                            .padding(15)
                            .frame(minHeight: 55)
                            .background(Palette.surface, in: RoundedRectangle(cornerRadius: 14))
                            .overlay(RoundedRectangle(cornerRadius: 14).strokeBorder(editing ? Palette.green : Palette.line, lineWidth: editing ? 1.5 : 1))
                            .accessibilityLabel("Enrollment link")
                            .accessibilityIdentifier("enrollment-link")
                        Text("Use the link provided by your IT team.")
                            .font(.footnote)
                            .foregroundStyle(Palette.secondary)
                    }
                    Button {
                        editing = false
                        Task { await model.enroll(address) }
                    } label: {
                        PrimaryLabel(text: model.spinning ? "Connecting" : "Continue", icon: "arrow.right", busy: model.spinning)
                    }
                    .buttonStyle(TouchStyle())
                    .disabled(model.spinning || address.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    .opacity(address.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? 0.63 : 1)
                    .accessibilityIdentifier("enroll-button")
                    if DataScannerViewController.isSupported {
                        Button {
                            if DataScannerViewController.isAvailable {
                                scannerOpen = true
                            } else {
                                model.error = "Camera access is unavailable. You can paste the enrollment link instead."
                            }
                        } label: {
                            Label("Scan enrollment QR code", systemImage: "qrcode.viewfinder")
                                .font(.subheadline.weight(.semibold))
                                .frame(maxWidth: .infinity, minHeight: 44)
                        }
                        .buttonStyle(TouchStyle())
                        .disabled(model.spinning)
                    }
                }
                if let error = model.error { InlineError(text: error) }
            }
            .modifier(IntroReveal())
            .foregroundStyle(Palette.ink)
            .frame(maxWidth: 540)
            .padding(.horizontal, 22)
            .padding(.top, 15)
            .padding(.bottom, 26)
            .frame(maxWidth: .infinity)
        }
        .defaultScrollAnchor(.top)
        .scrollDismissesKeyboard(.interactively)
        .sensoryFeedback(.success, trigger: model.session != nil) { oldValue, newValue in !oldValue && newValue }
        .animation(reduced ? nil : .spring(response: 0.38, dampingFraction: 0.82), value: model.error)
        .sheet(isPresented: $scannerOpen) {
            NavigationStack {
                InviteScanner { value in
                    address = value
                    scannerOpen = false
                    model.error = nil
                } failed: {
                    scannerOpen = false
                    model.error = "QR scanning is unavailable. You can paste the enrollment link instead."
                }
                .navigationTitle("Enrollment QR code")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        Button("Cancel") { scannerOpen = false }
                    }
                }
            }
        }
        .confirmationDialog("Use a new enrollment link?", isPresented: $confirmReset, titleVisibility: .visible) {
            Button("Clear this connection", role: .destructive) { model.reset(); address = "" }
        } message: {
            Text("This clears the app’s connection. You can remove an installed management profile in Settings.")
        }
    }

    private func resetButton(_ title: String) -> some View {
        Button(title) { confirmReset = true }
            .font(.subheadline.weight(.medium))
            .frame(maxWidth: .infinity, minHeight: 44)
            .buttonStyle(TouchStyle())
    }
}

enum WorkspaceTab: String, CaseIterable {
    case overview = "Device", apps = "Apps", mail = "Mail", inbox = "Inbox"

    var symbol: String {
        switch self {
        case .overview: "checkmark.shield"
        case .apps: "square.grid.2x2"
        case .mail: "envelope"
        case .inbox: "tray"
        }
    }
}

struct WorkspaceView: View {
    let model: AgentModel
    @Environment(\.accessibilityReduceMotion) private var reduced
    @Namespace private var selectionEffect
    @State private var tab: WorkspaceTab = {
#if VELOX_WORK_FOCUS
        .apps
#else
        .overview
#endif
    }()
    @State private var selectedMessage: Message?

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                header
                if let error = model.error { InlineError(text: error) }
                if let device = model.status {
                    Group {
                        switch tab {
                        case .overview: OverviewView(model: model, device: device)
                        case .apps:
                            if device.isAgentOnly {
                                WorkLinksView(model: model, device: device)
                            } else {
                                WorkAppsView(apps: device.installedWorkApps)
                            }
                        case .inbox: InboxView(messages: device.inbox, selection: $selectedMessage)
                        case .mail:
                            if let session = model.session, let policy = device.workMail {
                                WorkMailView(session: session, policy: policy).id(device.deviceID)
                            }
                        }
                    }
                    .id(tab)
                    .transition(reduced ? .identity : .opacity.combined(with: .offset(y: 11)))
                }
            }
            .frame(maxWidth: 670)
            .padding(.horizontal, 22)
            .padding(.vertical, 14)
            .frame(maxWidth: .infinity)
            .modifier(IntroReveal())
        }
        .refreshable { await model.refresh() }
        .onChange(of: model.status?.workMail?.revision) {
            if tab == .mail && !hasWorkMail { tab = .overview }
        }
        .safeAreaInset(edge: .bottom, spacing: 0) { tabBar }
        .sheet(item: $selectedMessage) { message in
            MessageView(model: model, original: message)
                .presentationDragIndicator(.visible)
        }
    }

    private var hasWorkMail: Bool { model.status?.workMail?.revision != nil }

    private var header: some View {
        HStack(alignment: .center, spacing: 14) {
            Text("Velox MDM")
                .font(.headline)
                .foregroundStyle(Palette.ink)
                .accessibilityAddTraits(.isHeader)
            Spacer(minLength: 4)
            Button {
                Task { await model.refresh() }
            } label: {
                ZStack {
                    if model.spinning { ProgressView().tint(Palette.green) }
                    else { Image(systemName: "arrow.clockwise").font(.system(size: 16, weight: .semibold)) }
                }
                .frame(width: 46, height: 46)
                .background(Palette.surface, in: Circle())
                .overlay(Circle().strokeBorder(Palette.line))
            }
            .buttonStyle(TouchStyle())
            .disabled(model.spinning)
            .accessibilityLabel("Sync device")
        }
    }

    private var tabBar: some View {
        HStack(spacing: 1) {
            ForEach(WorkspaceTab.allCases.filter { $0 != .mail || hasWorkMail }, id: \.self) { item in
                Button {
                    withAnimation(reduced ? nil : .spring(response: 0.42, dampingFraction: 0.80)) { tab = item }
                } label: {
                    HStack(spacing: 6) {
                        Image(systemName: item.symbol)
                            .imageScale(.medium)
                            .overlay(alignment: .topTrailing) {
                                if item == .inbox && (model.status?.unread ?? 0) > 0 {
                                    Circle().fill(Palette.rust).frame(width: 6, height: 6).offset(x: 3, y: -2)
                                }
                            }
                        Text(tabTitle(item))
                            .font(.subheadline.weight(.semibold))
                            .lineLimit(1)
                            .minimumScaleFactor(0.8)
                    }
                    .foregroundStyle(tab == item ? Palette.ink : Palette.secondary)
                    .frame(maxWidth: .infinity, minHeight: 45)
                    .background {
                        if tab == item {
                            Capsule().fill(Palette.mint)
                                .matchedGeometryEffect(id: "tab-selection", in: selectionEffect)
                        }
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(TouchStyle())
                .accessibilityAddTraits(tab == item ? .isSelected : [])
                .accessibilityIdentifier("tab-" + item.rawValue.lowercased())
                .accessibilityLabel(item == .apps && hasWorkMail ? "Work apps" : tabTitle(item))
                .accessibilityValue(item == .inbox && (model.status?.unread ?? 0) > 0
                                    ? "\(model.status?.unread ?? 0) unread" : "")
            }
        }
        .padding(4)
        .background(Palette.surface, in: Capsule())
        .overlay(Capsule().strokeBorder(Palette.line))
        .frame(maxWidth: 440)
        .padding(.horizontal, 21)
        .padding(.top, 6)
        .padding(.bottom, 4)
        .frame(maxWidth: .infinity)
        .background(Palette.canvas.opacity(0.97))
    }

    private func tabTitle(_ item: WorkspaceTab) -> String {
        guard item == .apps else { return item.rawValue }
        if model.status?.isAgentOnly == true { return "Work links" }
        return hasWorkMail ? "Apps" : "Work apps"
    }
}
