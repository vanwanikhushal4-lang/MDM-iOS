#if VELOX_WORK_FOCUS
import FamilyControls
import ManagedSettings
import SwiftUI

struct WorkFocusReport: Encodable, Sendable {
    enum State: String, Encodable, Sendable {
        case active, off, permissionRequired
    }
    let state: State
    var confirmedRevision: String? = nil
    var demoConsent: String? = nil
    var appliedCommandID: String? = nil
    var appPushToken: String? = nil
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
    static let maximum = 50
    static let store = ManagedSettingsStore(named: .init("velox-work-focus"))
    static var appPushToken: String?

    static var approved: Bool { AuthorizationCenter.shared.authorizationStatus == .approved }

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

    static func report(commandID: String? = nil) -> WorkFocusReport {
        guard approved else { return .init(state: .permissionRequired) }
        let active = isApplied(savedSelection())
        let consent = UserDefaults.standard.string(forKey: demoConsentKey)
        return .init(state: active ? .active : .off,
                     confirmedRevision: active || consent != nil ? UserDefaults.standard.string(forKey: confirmationKey) : nil,
                     demoConsent: consent, appliedCommandID: commandID,
                     appPushToken: consent == nil ? nil : appPushToken)
    }

    static func enableDemoControl(deviceID: String) {
        UserDefaults.standard.set(deviceID, forKey: demoDeviceKey)
        UserDefaults.standard.set(UUID().uuidString.lowercased(), forKey: demoConsentKey)
    }

    static func revokeDemoControl() {
        let defaults = UserDefaults.standard
        guard defaults.string(forKey: demoConsentKey) != nil else { return }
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

    static func apply(_ command: WorkFocusCommand, deviceID: String, revision: String?) -> Bool {
        let defaults = UserDefaults.standard
        guard approved, defaults.string(forKey: demoDeviceKey) == deviceID,
              defaults.string(forKey: demoConsentKey) == command.consent else { return false }
        if command.enabled {
            let selection = savedSelection()
            if let revision, command.revision == revision, defaults.string(forKey: confirmationKey) == revision,
               isValid(selection) {
                store.shield.applicationCategories = .all(except: selection.applicationTokens)
            }
        } else {
            store.clearAllSettings()
        }
        return true
    }
}

struct WorkFocusView: View {
    let assignedApps: [WorkApp]
    let assignmentRevision: String?
    let demoDeviceID: String?
    let demoUpdate: Int
    let onReportChanged: () -> Void
    private static let minimum = 6
    private var store: ManagedSettingsStore { WorkFocusSettings.store }
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.scenePhase) private var scene
    @AppStorage(WorkFocusSettings.confirmationKey) private var confirmedRevision = ""
    @AppStorage(WorkFocusSettings.demoConsentKey) private var demoConsent: String?
    @State private var selection = FamilyActivitySelection(includeEntireCategory: false)
    @State private var approved = false
    @State private var active = false
    @State private var authorizing = false
    @State private var picking = false
    @State private var confirming = false
    @State private var confirmingAssignment = false
    @State private var confirmingDemo = false
    @State private var error: String?

    private var count: Int { selection.applicationTokens.count }
    private var individualAppsOnly: Bool {
        selection.categoryTokens.isEmpty && selection.webDomainTokens.isEmpty
    }
    private var assignedCount: Int? { assignedApps.isEmpty ? nil : assignedApps.count }
    private var targetCount: Int { assignedCount ?? Self.minimum }
    private var selectionValid: Bool { approved && individualAppsOnly && (1...WorkFocusSettings.maximum).contains(count) }
    private var ready: Bool { selectionValid && (assignedCount == nil ? count >= targetCount : count == targetCount) }
    private var selectionConfirmed: Bool {
        (active || demoDeviceID != nil) && ready && assignmentRevision == confirmedRevision
    }
    private var motion: Animation? {
        reduceMotion ? nil : .spring(response: 0.46, dampingFraction: 0.82)
    }
    private var status: String {
        if active { return ready ? "Focus active" : "Focus active · update selection" }
        if !approved { return "Screen Time permission needed" }
        if !individualAppsOnly { return "Choose individual apps" }
        if count > WorkFocusSettings.maximum { return "Choose up to \(WorkFocusSettings.maximum) apps" }
        if ready { return demoConsent == nil ? "Ready to set up" : "Waiting for Headwind" }
        return assignedCount == nil ? "Choose at least \(targetCount) work apps" : "Choose \(targetCount) work apps"
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack(spacing: 15) {
                ZStack {
                    Circle().strokeBorder(Palette.leaf.opacity(0.24), lineWidth: 3)
                    Circle().trim(from: 0, to: min(1, Double(count) / Double(targetCount)))
                        .stroke(Palette.leaf, style: StrokeStyle(lineWidth: 3, lineCap: .round))
                        .rotationEffect(.degrees(-90))
                    Image(systemName: active ? "lock.fill" : "square.grid.2x2")
                        .contentTransition(.symbolEffect(.replace))
                }
                .foregroundStyle(Palette.leaf)
                .frame(width: 53, height: 53)
                .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 5) {
                    Text("Work Focus").font(.title2.weight(.semibold))
                    Text(status).font(.subheadline).foregroundStyle(.white.opacity(0.83))
                        .contentTransition(.opacity)
                }
                Spacer(minLength: 0)
            }
            Text("\(count) work apps selected")
                .font(.footnote.weight(.semibold))
                .foregroundStyle(Palette.leaf)
                .contentTransition(reduceMotion ? .identity : .numericText())
                .accessibilityIdentifier("work-focus-count")
            Text(demoConsent != nil ? "Headwind controls this demo. Disconnect to restore access on this iPhone."
                 : demoDeviceID != nil ? "Match the work app list, then allow Headwind to start and end the demo."
                 : active && !ready
                 ? "End Focus, then select the \(targetCount) apps shown in Work apps."
                 : !active && assignedCount != nil && count > targetCount
                 ? "Remove extra apps below until the selection matches Work apps."
                 : active ? "Screen Time shields other eligible apps until you end focus."
                 : "Start focus to keep the selected apps available and shield other eligible apps.")
                .font(.subheadline).foregroundStyle(.white.opacity(0.85))
            if let error { InlineError(text: error) }
            if demoConsent != nil {
                Button {
                    WorkFocusSettings.revokeDemoControl()
                    reload()
                    onReportChanged()
                } label: {
                    focusButton("Disconnect demo control", icon: "link.badge.minus")
                }
                .accessibilityIdentifier("work-focus-disconnect-demo")
            } else if active {
                if ready && assignmentRevision != nil {
                    if selectionConfirmed {
                        Label("Work apps confirmed on this iPhone", systemImage: "checkmark.circle.fill")
                            .font(.footnote.weight(.semibold))
                            .foregroundStyle(Palette.leaf)
                            .transition(reduceMotion ? .identity : .opacity.combined(with: .offset(y: 6)))
                    } else {
                        Button { confirmingAssignment = true } label: {
                            focusButton("Confirm work apps", icon: "checkmark.circle")
                        }
                        .accessibilityIdentifier("work-focus-confirm-work-apps")
                    }
                }
                Button(action: stop) {
                    focusButton("End Focus", icon: "lock.open")
                }
                .accessibilityIdentifier("work-focus-stop")
            } else if !approved {
                Button {
                    Task { await authorize() }
                } label: {
                    focusButton(authorizing ? "Requesting access" : "Allow Screen Time", icon: "person.badge.shield.checkmark")
                }
                .disabled(authorizing)
                .accessibilityIdentifier("work-focus-authorize")
            } else {
                Button {
                    error = nil
                    picking = true
                } label: {
                    focusButton(count == 0 ? "Choose Work Apps" : "Edit Work Apps", icon: "square.grid.2x2")
                }
                .accessibilityIdentifier("work-focus-choose")
                if ready && demoDeviceID != nil {
                    Button {
                        if selectionConfirmed { confirmingDemo = true }
                        else { confirmingAssignment = true }
                    } label: {
                        focusButton(selectionConfirmed ? "Allow console control" : "Confirm work apps",
                                    icon: selectionConfirmed ? "link" : "checkmark.circle")
                    }
                    .accessibilityIdentifier(selectionConfirmed ? "work-focus-allow-demo" : "work-focus-confirm-work-apps")
                    .transition(reduceMotion ? .identity : .opacity.combined(with: .offset(y: 8)))
                } else if ready {
                    Button { confirming = true } label: {
                        focusButton("Start Focus", icon: "lock")
                    }
                    .accessibilityIdentifier("work-focus-start")
                    .transition(reduceMotion ? .identity : .opacity.combined(with: .offset(y: 8)))
                }
            }
            if approved && count > 0 {
                selectedApps
            }
        }
        .foregroundStyle(.white)
        .buttonStyle(TouchStyle())
        .padding(18)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Palette.ink.gradient, in: RoundedRectangle(cornerRadius: 22))
        .animation(motion, value: count)
        .animation(motion, value: approved)
        .animation(motion, value: active)
        .animation(motion, value: ready)
        .animation(motion, value: selectionConfirmed)
        .animation(motion, value: demoConsent)
        .familyActivityPicker(isPresented: $picking, selection: $selection)
        .onChange(of: picking) { _, presented in
            if !presented && approved { saveSelection() }
        }
        .confirmationDialog("Start Work Focus?", isPresented: $confirming, titleVisibility: .visible) {
            Button("Start Focus", action: start)
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("Your selected apps stay available. You can end focus from this screen at any time.")
        }
        .confirmationDialog("Confirm work apps?", isPresented: $confirmingAssignment, titleVisibility: .visible) {
            Button("Confirm match", action: confirmAssignment)
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("Confirm these are the apps you selected for Work Focus. Headwind will show the list as confirmed.\n\n\(assignedApps.map(\.name).joined(separator: ", "))")
        }
        .confirmationDialog("Allow Headwind to control Work Focus?", isPresented: $confirmingDemo, titleVisibility: .visible) {
            Button("Allow console control") {
                guard let demoDeviceID, selectionConfirmed, WorkFocusSettings.approved else { return }
                WorkFocusSettings.enableDemoControl(deviceID: demoDeviceID)
                onReportChanged()
            }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("Headwind can shield apps outside your work list on this test iPhone. You can disconnect here at any time.")
        }
        .onAppear { reload() }
        .onChange(of: assignmentRevision) {
            confirmingAssignment = false
            confirmingDemo = false
        }
        .onChange(of: demoUpdate) { reload() }
        .onChange(of: scene) { _, phase in
            if phase == .active && !picking { reload() }
        }
    }

    private var selectedApps: some View {
        LazyVGrid(columns: [GridItem(.adaptive(minimum: 135), spacing: 8)], alignment: .leading, spacing: 8) {
            ForEach(Array(selection.applicationTokens), id: \.self) { token in
                HStack(spacing: 4) {
                    Label(token)
                        .font(.subheadline)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    if !active && demoConsent == nil {
                        Button {
                            selection.applicationTokens.remove(token)
                            saveSelection()
                        } label: {
                            Image(systemName: "xmark.circle.fill")
                                .foregroundStyle(Palette.leaf)
                                .frame(width: 44, height: 44)
                        }
                        .accessibilityLabel("Remove from Work Focus")
                    }
                }
                .frame(minHeight: 44)
                .padding(.leading, 8)
                .background(.white.opacity(0.12), in: RoundedRectangle(cornerRadius: 10))
                .transition(reduceMotion ? .identity : .opacity.combined(with: .scale(scale: 0.93)))
            }
        }
        .padding(.top, 3)
    }

    private func focusButton(_ title: String, icon: String) -> some View {
        Label(title, systemImage: icon)
            .font(.subheadline.weight(.semibold))
            .frame(maxWidth: .infinity, minHeight: 45)
            .foregroundStyle(Palette.ink)
            .background(Palette.leaf, in: RoundedRectangle(cornerRadius: 13))
    }

    private func authorize() async {
        authorizing = true
        defer { authorizing = false }
        do {
            try await AuthorizationCenter.shared.requestAuthorization(for: .individual)
            error = nil
            reload()
            onReportChanged()
        } catch {
            self.error = "Screen Time permission was unavailable. Try again or check Settings."
        }
    }

    private func reload() {
        approved = WorkFocusSettings.approved
        selection = approved ? WorkFocusSettings.savedSelection() : FamilyActivitySelection(includeEntireCategory: false)
        active = approved && WorkFocusSettings.isApplied(selection)
        if !active {
            if store.shield.applicationCategories != nil { store.clearAllSettings() }
            if !approved || demoDeviceID == nil { confirmedRevision = "" }
        }
    }

    private func saveSelection() {
        guard let data = try? JSONEncoder().encode(selection) else { return }
        UserDefaults.standard.set(data, forKey: WorkFocusSettings.selectionKey)
        confirmedRevision = ""
    }

    private func start() {
        guard ready, AuthorizationCenter.shared.authorizationStatus == .approved else {
            reload()
            return
        }
        saveSelection()
        let policy: ShieldSettings.ActivityCategoryPolicy<Application> = .all(except: selection.applicationTokens)
        store.shield.applicationCategories = policy
        active = store.shield.applicationCategories == policy
        if !active { error = "Screen Time couldn’t apply this focus session." }
        onReportChanged()
    }

    private func confirmAssignment() {
        guard ready, let assignmentRevision, WorkFocusSettings.approved,
              demoDeviceID != nil || WorkFocusSettings.isApplied(selection) else { return }
        confirmedRevision = assignmentRevision
        onReportChanged()
    }

    private func stop() {
        store.clearAllSettings()
        active = store.shield.applicationCategories != nil
        error = active ? "Screen Time hasn’t cleared the focus session. Try End Focus again." : nil
        if !active { confirmedRevision = "" }
        onReportChanged()
    }
}
#endif
