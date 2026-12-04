import Foundation
import Security

enum SessionVault {
    private static let query: [String: Any] = [
        kSecClass as String: kSecClassGenericPassword,
        kSecAttrService as String: "com.velox.mdm.agent",
        kSecAttrAccount as String: "session"
    ]

    static func load() -> Session? {
        var request = query
        request[kSecReturnData as String] = true
        request[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: CFTypeRef?
        guard SecItemCopyMatching(request as CFDictionary, &result) == errSecSuccess,
              let data = result as? Data else { return nil }
        return try? JSONDecoder().decode(Session.self, from: data)
    }

    static func save(_ session: Session) throws {
        let data = try JSONEncoder().encode(session)
        let result = SecItemUpdate(query as CFDictionary, [kSecValueData: data] as CFDictionary)
        guard result == errSecItemNotFound else {
            if result != errSecSuccess { throw AgentError.storage(result) }
            return
        }
        var item = query
        item[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        item[kSecValueData as String] = data
        let inserted = SecItemAdd(item as CFDictionary, nil)
        if inserted != errSecSuccess { throw AgentError.storage(inserted) }
    }

    static func clear() throws {
        let result = SecItemDelete(query as CFDictionary)
        if result != errSecSuccess && result != errSecItemNotFound { throw AgentError.storage(result) }
    }
}

final class AgentTransportDelegate: NSObject, URLSessionTaskDelegate, Sendable {
    private let stagingOrigin = (Bundle.main.object(forInfoDictionaryKey: "VeloxStagingOrigin") as? String).flatMap(URL.init(string:))
    private let stagingRoot = (Bundle.main.object(forInfoDictionaryKey: "VeloxStagingRoot") as? String).flatMap { Data(base64Encoded: $0) }

    func urlSession(
        _ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest, completionHandler: @escaping @Sendable (URLRequest?) -> Void
    ) {
        completionHandler(nil)
    }

    func urlSession(
        _ session: URLSession, didReceive challenge: URLAuthenticationChallenge,
        completionHandler: @escaping @Sendable (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
    ) {
        let space = challenge.protectionSpace
        guard let origin = stagingOrigin, Session.isOrigin(origin), let root = stagingRoot,
              space.authenticationMethod == NSURLAuthenticationMethodServerTrust,
              space.host.caseInsensitiveCompare(origin.host ?? "") == .orderedSame,
              space.port == (origin.port ?? 443) else {
            completionHandler(.performDefaultHandling, nil)
            return
        }
        guard let trust = space.serverTrust, let certificate = SecCertificateCreateWithData(nil, root as CFData),
              SecTrustSetPolicies(trust, SecPolicyCreateSSL(true, space.host as CFString)) == errSecSuccess,
              SecTrustSetAnchorCertificates(trust, [certificate] as CFArray) == errSecSuccess,
              SecTrustSetAnchorCertificatesOnly(trust, true) == errSecSuccess,
              SecTrustEvaluateWithError(trust, nil) else {
            completionHandler(.cancelAuthenticationChallenge, nil)
            return
        }
        completionHandler(.useCredential, URLCredential(trust: trust))
    }
}

actor AgentClient {
    private struct ServerError: Decodable { let error: String }
    private struct Empty: Encodable {}
    private struct CommandReceipt: Decodable { let commandID: String }
    private struct EnrollmentRequest: Encodable { let code: String }
    private struct WorkAccessReceipt: Encodable { let commandID: String; let enabled: Bool }
    private struct ReplyRequest: Encodable { let id: String; let body: String }

    private let transport: URLSession

    init() {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.waitsForConnectivity = true
        configuration.timeoutIntervalForRequest = 15
        configuration.timeoutIntervalForResource = 25
        transport = URLSession(configuration: configuration, delegate: AgentTransportDelegate(), delegateQueue: nil)
    }

    func enroll(_ invite: Invite) async throws -> EnrollmentReceipt {
        let result: EnrollmentReceipt = try await request(
            base: invite.server, path: "enroll", body: EnrollmentRequest(code: invite.code)
        )
        if result.status.isAgentOnly && result.status.enrollment == .paired && result.profileURL == nil { return result }
        guard let profileURL = result.profileURL, Session.sameOrigin(profileURL, invite.server),
              profileURL.path.hasPrefix("/profiles/"), profileURL.query == nil,
              profileURL.pathExtension == "mobileconfig" else { throw AgentError.invalidResponse }
        return result
    }

    func checkIn(_ session: Session, report: DeviceReport) async throws -> DeviceStatus {
        try await request(base: session.server, path: "checkin", token: session.token, body: report)
    }

    func acknowledge(_ workAccess: WorkAccess, session: Session) async throws {
        let _: DeviceStatus = try await request(base: session.server, path: "work-access/acknowledge", token: session.token,
                                                body: WorkAccessReceipt(commandID: workAccess.commandID, enabled: workAccess.enabled))
    }

    func read(_ id: String, session: Session) async throws -> DeviceStatus {
        try await request(base: session.server, path: "messages/\(id)/read", token: session.token, body: Empty())
    }

    func reply(_ body: String, id: String, requestID: UUID, session: Session) async throws -> DeviceStatus {
        try await request(base: session.server, path: "messages/\(id)/reply", token: session.token,
                          body: ReplyRequest(id: requestID.uuidString.lowercased(), body: body))
    }

    func share(_ location: LocationReport, session: Session) async throws -> DeviceStatus {
        try await request(base: session.server, path: "location", token: session.token, body: location)
    }

    func install(_ app: CatalogApp, session: Session) async throws {
        let _: CommandReceipt = try await request(
            base: session.server, path: "apps/\(app.id)/install", token: session.token, body: Empty()
        )
    }

    private func request<Body: Encodable, Result: Decodable>(
        base: URL, path: String, token: String? = nil, body: Body
    ) async throws -> Result {
        guard Session.isOrigin(base) else { throw AgentError.invalidResponse }
        var request = URLRequest(url: base.appending(path: "/api/agent/" + path))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        if let token { request.setValue("Bearer " + token, forHTTPHeaderField: "Authorization") }
        request.httpBody = try JSONEncoder().encode(body)
        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await transport.data(for: request)
        } catch {
            try Task.checkCancellation()
            throw AgentError.network
        }
        guard let response = response as? HTTPURLResponse else { throw AgentError.invalidResponse }
        guard (200..<300).contains(response.statusCode) else {
            let description = (try? JSONDecoder().decode(ServerError.self, from: data))?.error
            throw AgentError.server(response.statusCode, description ?? "The management service returned an error.")
        }
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .custom { decoder in
            let value = try decoder.singleValueContainer().decode(String.self)
            let fractional = ISO8601DateFormatter()
            fractional.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
            if let date = fractional.date(from: value) ?? ISO8601DateFormatter().date(from: value) { return date }
            throw AgentError.invalidResponse
        }
        do { return try decoder.decode(Result.self, from: data) }
        catch { throw AgentError.invalidResponse }
    }
}
