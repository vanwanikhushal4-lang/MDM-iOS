import AuthenticationServices
import ImageIO
import SwiftUI
import UIKit

private struct MailAuthorization: Decodable, Sendable {
    let authorizationURL: URL
    let state: String
    let proof: String
}

private struct MailUnlock: Decodable, Sendable {
    let key: String
}

private struct MailPage: Decodable, Sendable {
    let messages: [MailItem]
    let nextOffset: Int?
}

private struct MailItem: Decodable, Identifiable, Sendable {
    let id: String
    let subject: String
    let sender: String?
    let senderAddress: String?
    let receivedAt: Date?
    let isRead: Bool
    let hasAttachments: Bool
    let body: String?
    let attachments: [MailAttachment]?

    var senderName: String { sender ?? senderAddress ?? "Unknown sender" }
}

private struct MailAttachment: Decodable, Identifiable, Sendable {
    let id: String
    let name: String
    let type: String
    let previewable: Bool
    let content: Data?
}

@MainActor
private final class WorkMailBrowser: NSObject, ASWebAuthenticationPresentationContextProviding {
    private var browser: ASWebAuthenticationSession?

    func open(_ url: URL) async throws -> URL {
        guard url.scheme == "https", url.host == "login.microsoftonline.com", url.port == nil,
              url.user == nil, url.password == nil, url.path.hasSuffix("/oauth2/v2.0/authorize") else {
            throw AgentError.invalidResponse
        }
        return try await withCheckedThrowingContinuation { continuation in
            let authentication = ASWebAuthenticationSession(url: url, callback: .customScheme("velox-work-mail")) { callback, error in
                if let callback {
                    continuation.resume(returning: callback)
                } else {
                    continuation.resume(throwing: error ?? AgentError.invalidResponse)
                }
            }
            authentication.presentationContextProvider = self
            authentication.prefersEphemeralWebBrowserSession = true
            browser = authentication
            if !authentication.start() {
                browser = nil
                continuation.resume(throwing: AgentError.invalidResponse)
            }
        }
    }

    func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
        let windows = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.flatMap(\.windows)
        return windows.first(where: \.isKeyWindow) ?? ASPresentationAnchor()
    }

    func cancel() {
        browser?.cancel()
        browser = nil
    }
}

@MainActor @Observable
private final class WorkMailModel {
    private let client = AgentClient()
    private let browser = WorkMailBrowser()
    private var epoch = 0
    private var foreground = false
    private var key: String?
    private var unlockUntil: Date?
    private var nextOffset: Int?
    private(set) var loaded = false
    private(set) var busy = false
    private(set) var signingIn = false
    private(set) var messages: [MailItem] = []
    private(set) var message: MailItem?
    private(set) var attachment: MailAttachment?
    private(set) var verified = false
    private(set) var status: WorkMailStatus
    var error: String?

    var unlocked: Bool { !status.pinRequired || key != nil }
    var hasNextPage: Bool { nextOffset != nil }

    init(status: WorkMailStatus) { self.status = status }

    func setForeground(_ active: Bool) {
        foreground = active
        if !active { clear() }
    }

    func close() {
        setForeground(false)
        browser.cancel()
    }

    func clear() {
        epoch += 1
        verified = false
        busy = false
        error = nil
        key = nil
        unlockUntil = nil
        nextOffset = nil
        loaded = false
        messages = []
        message = nil
        attachment = nil
    }

    private func update(_ newStatus: WorkMailStatus) {
        if status.revision != newStatus.revision || status.connected != newStatus.connected ||
            unlockUntil.map({ $0 <= .now }) == true { clear() }
        status = newStatus
        verified = true
    }

    func synchronize(_ session: Session, loadInbox: Bool = true) async {
        guard foreground, !signingIn else { return }
        let attempt = epoch
        do {
            let latest: WorkMailStatus = try await client.workMail(.status, session: session)
            guard foreground, epoch == attempt, !Task.isCancelled else { return }
            update(latest)
            await acknowledge(session)
            if loadInbox && status.enabled && status.connected && unlocked && !loaded {
                await inbox(session, append: false)
            }
        } catch {
            guard foreground, epoch == attempt, !Task.isCancelled else { return }
            clear()
            self.error = "Work Mail couldn’t verify access. Reconnect and try again."
        }
    }

    private func acknowledge(_ session: Session) async {
        guard status.needsConfirmation == true, let revision = status.revision else { return }
        let attempt = epoch
        let receipt: WorkMailStatus? = try? await client.workMail(.acknowledge, session: session,
            input: WorkMailRequest(revision: revision))
        guard foreground, epoch == attempt, !Task.isCancelled, let receipt else { return }
        update(receipt)
    }

    func signIn(_ session: Session) async {
        guard !signingIn, foreground else { return }
        signingIn = true
        error = nil
        defer { signingIn = false }
        do {
            let start: MailAuthorization = try await client.workMail(.start, session: session)
            try Task.checkCancellation()
            let callback = try await browser.open(start.authorizationURL)
            let items = URLComponents(url: callback, resolvingAgainstBaseURL: false)?.queryItems ?? []
            guard callback.scheme == "velox-work-mail", callback.host == "return",
                  items.filter({ $0.name == "state" }).map(\.value) == [start.state] else {
                throw AgentError.invalidResponse
            }
            try Task.checkCancellation()
            let result: WorkMailStatus = try await client.workMail(.finish, session: session,
                input: WorkMailRequest(state: start.state, proof: start.proof))
            guard !Task.isCancelled else { return }
            update(result)
            if foreground && unlocked { await inbox(session, append: false) }
        } catch let canceled as ASWebAuthenticationSessionError where canceled.code == .canceledLogin {
            return
        } catch {
            if !Task.isCancelled { self.error = error.localizedDescription }
        }
    }

    func submitPIN(_ pin: String, session: Session) async {
        guard let result: MailUnlock = await perform(status.pinSet ? .pinUnlock : .pinSetup, session: session,
                input: WorkMailRequest(pin: pin), clearOnAccessError: false) else { return }
        key = result.key
        unlockUntil = Date().addingTimeInterval(5 * 60)
        if !status.pinSet { await synchronize(session) }
        else { await inbox(session, append: false) }
    }

    func inbox(_ session: Session, append: Bool) async {
        if append && nextOffset == nil { return }
        guard let page: MailPage = await perform(.inbox, session: session,
                input: WorkMailRequest(key: key, offset: append ? nextOffset : nil)) else { return }
        if append {
            let existing = Set(messages.map(\.id))
            messages.append(contentsOf: page.messages.filter { !existing.contains($0.id) })
        } else { messages = page.messages }
        nextOffset = page.nextOffset
        loaded = true
    }

    func open(_ item: MailItem, session: Session) async {
        if let full: MailItem = await perform(.message, session: session,
                input: WorkMailRequest(key: key, messageID: item.id)) {
            message = full
        }
    }

    func preview(_ file: MailAttachment, session: Session) async {
        guard let message else { return }
        if let content: MailAttachment = await perform(.attachment, session: session,
                input: WorkMailRequest(key: key, messageID: message.id, attachmentID: file.id)) {
            attachment = content
        }
    }

    func back() {
        if attachment != nil { attachment = nil } else { message = nil }
        error = nil
    }

    func disconnect(_ session: Session) async {
        if let result: WorkMailStatus = await perform(.disconnect, session: session, input: WorkMailRequest()) {
            clear()
            update(result)
        }
    }

    private func perform<Result: Decodable>(
        _ action: WorkMailAction, session: Session, input: WorkMailRequest, clearOnAccessError: Bool = true
    ) async -> Result? {
        guard foreground, verified, !busy else { return nil }
        let attempt = epoch
        busy = true
        error = nil
        defer { if epoch == attempt { busy = false } }
        do {
            let result: Result = try await client.workMail(action, session: session, input: input)
            guard foreground, epoch == attempt, !Task.isCancelled else { return nil }
            return result
        } catch {
            guard foreground, epoch == attempt, !Task.isCancelled else { return nil }
            if clearOnAccessError, case AgentError.server(let code, _) = error, [401, 403, 409, 423].contains(code) {
                clear()
                await synchronize(session, loadInbox: false)
            }
            self.error = error.localizedDescription
            return nil
        }
    }
}

struct WorkMailView: View {
    let session: Session
    let policy: WorkMailStatus
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.accessibilityReduceMotion) private var reduced
    @State private var mail: WorkMailModel
    @State private var pin = ""
    @State private var confirmation = ""
    @State private var confirmDisconnect = false
    @State private var attempt: Task<Void, Never>?

    init(session: Session, policy: WorkMailStatus) {
        self.session = session
        self.policy = policy
        _mail = State(initialValue: WorkMailModel(status: policy))
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            header
            if scenePhase == .active {
                content
                    .id(contentID)
                    .transition(reduced ? .opacity : .opacity.combined(with: .offset(y: 8)))
                if let error = mail.error { InlineError(text: error) }
            }
        }
        .foregroundStyle(Palette.ink)
        .textSelection(.disabled)
        .privacySensitive()
        .animation(reduced ? nil : .spring(response: 0.37, dampingFraction: 0.87), value: contentID)
        .transaction {
            if reduced || scenePhase != .active || !mail.status.enabled || !mail.verified {
                $0.animation = nil
            }
        }
        .task(id: scenePhase) {
            mail.setForeground(scenePhase == .active)
            guard scenePhase == .active else { return }
            while !Task.isCancelled {
                await mail.synchronize(session)
                do { try await Task.sleep(for: .seconds(12)) } catch { break }
            }
        }
        .onChange(of: scenePhase) {
            if scenePhase != .active {
                mail.setForeground(false)
                pin = ""
                confirmation = ""
            }
        }
        .onChange(of: policy.revision) {
            mail.clear()
            Task { await mail.synchronize(session) }
        }
        .onDisappear {
            attempt?.cancel()
            mail.close()
        }
        .confirmationDialog("Disconnect Work Mail?", isPresented: $confirmDisconnect, titleVisibility: .visible) {
            Button("Disconnect", role: .destructive) { run { await mail.disconnect(session) } }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("Velox will clear the open inbox and ask you to sign in again.")
        }
    }

    private var contentID: String {
        if !mail.verified { return "checking" }
        if !mail.status.enabled { return "off" }
        if !mail.status.connected { return "sign-in" }
        if !mail.unlocked { return "pin" }
        return mail.attachment?.id ?? mail.message?.id ?? "inbox"
    }

    private var header: some View {
        HStack(alignment: .center, spacing: 12) {
            TileIcon(name: "envelope.badge.shield.half.filled")
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 3) {
                Text("Work Mail").font(.title2.weight(.semibold)).accessibilityAddTraits(.isHeader)
                if scenePhase == .active && mail.verified, let account = mail.status.account {
                    Text(account).font(.subheadline).foregroundStyle(Palette.secondary)
                }
            }
            Spacer(minLength: 0)
            if scenePhase == .active && mail.verified && mail.status.connected && mail.message == nil {
                Menu {
                    Button("Refresh inbox", systemImage: "arrow.clockwise") { run { await mail.inbox(session, append: false) } }
                        .disabled(!mail.unlocked || mail.busy)
                    if mail.status.pinRequired && mail.unlocked {
                        Button("Lock Work Mail", systemImage: "lock") {
                            mail.clear()
                            Task { await mail.synchronize(session) }
                        }
                    }
                    Button("Disconnect", systemImage: "rectangle.portrait.and.arrow.right", role: .destructive) {
                        confirmDisconnect = true
                    }
                } label: {
                    Image(systemName: "ellipsis.circle")
                        .font(.title3).frame(minWidth: 44, minHeight: 44)
                }
                .accessibilityLabel("Work Mail options")
            }
        }
    }

    @ViewBuilder private var content: some View {
        if !mail.verified {
            if mail.error == nil { ProgressView("Checking Work Mail access").tint(Palette.green) }
            else { primary("Try again", icon: "arrow.clockwise") { await mail.synchronize(session) } }
        } else if !mail.status.enabled {
            EmptyTile(icon: "envelope.badge.shield.half.filled", title: "Work Mail access is off",
                      description: "Contact your organization to reconnect your work account.")
        } else if !mail.status.connected {
            EmptyTile(icon: "person.crop.circle.badge.checkmark", title: "Connect your work account",
                      description: "Use your Microsoft 365 sign-in to open your work inbox.")
            primary(mail.signingIn ? "Connecting" : "Sign in with Microsoft", icon: "arrow.right", busy: mail.signingIn) {
                await mail.signIn(session)
            }
            .disabled(mail.signingIn)
        } else if !mail.unlocked {
            pinForm
        } else if let attachment = mail.attachment {
            backButton("Back to message")
            MailAttachmentPreview(attachment: attachment)
        } else if let message = mail.message {
            backButton("Back to inbox")
            detail(message)
        } else {
            inbox
        }
    }

    private var pinForm: some View {
        VStack(alignment: .leading, spacing: 12) {
            SectionTitle(title: mail.status.pinSet ? "Unlock Work Mail" : "Set a Work Mail PIN")
            SecureField("Six-digit PIN", text: $pin)
                .keyboardType(.numberPad)
                .padding(14).frame(minHeight: 49)
                .background(Palette.surface, in: RoundedRectangle(cornerRadius: 12))
            if !mail.status.pinSet {
                SecureField("Confirm PIN", text: $confirmation)
                    .keyboardType(.numberPad)
                    .padding(14).frame(minHeight: 49)
                    .background(Palette.surface, in: RoundedRectangle(cornerRadius: 12))
            }
            primary(mail.status.pinSet ? "Unlock" : "Set PIN", icon: "lock.open", busy: mail.busy) {
                let submitted = pin
                pin = ""
                confirmation = ""
                await mail.submitPIN(submitted, session: session)
            }
            .disabled(mail.busy || pin.range(of: #"^[0-9]{6}$"#, options: .regularExpression) == nil ||
                      (!mail.status.pinSet && pin != confirmation))
        }
    }

    @ViewBuilder private var inbox: some View {
        if !mail.loaded {
            if mail.error == nil { ProgressView("Loading inbox").tint(Palette.green) }
            else { primary("Try again", icon: "arrow.clockwise") { await mail.inbox(session, append: false) } }
        } else if mail.messages.isEmpty {
            EmptyTile(icon: "tray", title: "Your inbox is empty", description: "New work messages will appear here.")
        } else {
            SectionTitle(title: "Inbox")
            LazyVStack(spacing: 8) {
                ForEach(mail.messages) { item in
                    Button {
                        run { await mail.open(item, session: session) }
                    } label: {
                        Tile {
                            HStack(alignment: .top, spacing: 11) {
                                Circle().fill(item.isRead ? Palette.line : Palette.green)
                                    .frame(width: 7, height: 7).padding(.top, 6)
                                    .accessibilityHidden(true)
                                VStack(alignment: .leading, spacing: 5) {
                                    HStack {
                                        Text(item.senderName).font(.subheadline.weight(.semibold)).lineLimit(1)
                                        Spacer(minLength: 5)
                                        if let date = item.receivedAt {
                                            Text(date, format: .dateTime.month(.abbreviated).day())
                                                .font(.caption).foregroundStyle(Palette.secondary)
                                        }
                                    }
                                    Text(item.subject).font(.subheadline).lineLimit(2)
                                }
                                if item.hasAttachments { Image(systemName: "paperclip").foregroundStyle(Palette.secondary) }
                            }
                            .frame(minHeight: 44)
                        }
                    }
                    .buttonStyle(TouchStyle())
                    .disabled(mail.busy)
                    .accessibilityValue(item.isRead ? "" : "Unread")
                }
            }
            if mail.hasNextPage {
                primary("Load older messages", icon: "arrow.down", busy: mail.busy) { await mail.inbox(session, append: true) }
                    .disabled(mail.busy)
            }
        }
    }

    private func detail(_ item: MailItem) -> some View {
        VStack(alignment: .leading, spacing: 14) {
            Text(verbatim: item.subject).font(.title3.weight(.semibold)).accessibilityAddTraits(.isHeader)
            Text(verbatim: item.senderName).font(.subheadline.weight(.medium))
            if let date = item.receivedAt {
                Text(date, format: .dateTime.month(.abbreviated).day().hour().minute())
                    .font(.caption).foregroundStyle(Palette.secondary)
            }
            Divider()
            Text(verbatim: item.body ?? "")
                .font(.body)
                .frame(maxWidth: .infinity, alignment: .leading)
                .textSelection(.disabled)
            if let attachments = item.attachments, !attachments.isEmpty {
                SectionTitle(title: "Attachments")
                ForEach(attachments) { file in
                    Button {
                        run { await mail.preview(file, session: session) }
                    } label: {
                        Tile {
                            HStack {
                                Label(file.name, systemImage: "doc")
                                Spacer(minLength: 8)
                                Text(file.previewable ? "Preview" : "No preview")
                                    .font(.caption).foregroundStyle(Palette.secondary)
                            }
                            .frame(minHeight: 44)
                        }
                    }
                    .buttonStyle(TouchStyle())
                    .disabled(!file.previewable || mail.busy)
                }
            }
        }
    }

    private func backButton(_ label: String) -> some View {
        Button {
            attempt?.cancel()
            withAnimation(reduced ? nil : .spring(response: 0.34, dampingFraction: 0.9)) { mail.back() }
        } label: {
            Label(label, systemImage: "chevron.backward").font(.subheadline.weight(.semibold))
                .frame(minHeight: 44)
        }
        .foregroundStyle(Palette.green)
        .buttonStyle(TouchStyle())
    }

    private func primary(_ title: String, icon: String, busy: Bool = false,
                         _ action: @escaping @MainActor () async -> Void) -> some View {
        Button { run(action) } label: { PrimaryLabel(text: title, icon: icon, busy: busy) }
            .buttonStyle(TouchStyle())
    }

    private func run(_ action: @escaping @MainActor () async -> Void) {
        attempt?.cancel()
        attempt = Task { await action() }
    }
}

private struct MailAttachmentPreview: View {
    let attachment: MailAttachment
    @State private var page = 1

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text(verbatim: attachment.name).font(.headline).accessibilityAddTraits(.isHeader)
            if let data = attachment.content {
                switch attachment.type {
                case "text/plain":
                    Text(verbatim: String(decoding: data.prefix(200_000), as: UTF8.self))
                        .textSelection(.disabled)
                case "application/pdf":
                    if let provider = CGDataProvider(data: data as CFData), let document = CGPDFDocument(provider),
                       let pdfPage = document.page(at: page), let image = Self.render(pdfPage) {
                        Image(uiImage: image).resizable().scaledToFit().accessibilityLabel("PDF page \(page)")
                        if document.numberOfPages > 1 {
                            HStack {
                                Button("Previous") { page -= 1 }.disabled(page <= 1)
                                Spacer()
                                Text("Page \(page) of \(document.numberOfPages)").font(.caption)
                                Spacer()
                                Button("Next") { page += 1 }.disabled(page >= document.numberOfPages)
                            }
                            .buttonStyle(TouchStyle())
                        }
                    } else { unavailable }
                case "image/jpeg", "image/png":
                    if let source = CGImageSourceCreateWithData(data as CFData, nil),
                       let image = CGImageSourceCreateThumbnailAtIndex(source, 0, [
                           kCGImageSourceCreateThumbnailFromImageAlways: true,
                           kCGImageSourceCreateThumbnailWithTransform: true,
                           kCGImageSourceThumbnailMaxPixelSize: 1600
                       ] as CFDictionary) {
                        Image(decorative: image, scale: 1).resizable().scaledToFit()
                            .accessibilityLabel("Attachment preview")
                    } else { unavailable }
                default: unavailable
                }
            } else { unavailable }
        }
    }

    private var unavailable: some View {
        EmptyTile(icon: "doc", title: "Preview unavailable", description: "Velox couldn’t display this attachment.")
    }

    private static func render(_ page: CGPDFPage) -> UIImage? {
        let box = page.getBoxRect(.cropBox).size
        guard box.width > 0, box.width.isFinite, box.height > 0, box.height.isFinite else { return nil }
        let scale = min(900 / box.width, 1200 / box.height)
        let size = CGSize(width: max(1, box.width * scale), height: max(1, box.height * scale))
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        format.opaque = true
        return UIGraphicsImageRenderer(size: size, format: format).image { renderer in
            UIColor.white.setFill()
            renderer.fill(CGRect(origin: .zero, size: size))
            let context = renderer.cgContext
            context.translateBy(x: 0, y: size.height)
            context.scaleBy(x: 1, y: -1)
            context.concatenate(page.getDrawingTransform(.cropBox, rect: CGRect(origin: .zero, size: size), rotate: 0,
                                                         preserveAspectRatio: true))
            context.drawPDFPage(page)
        }
    }
}
