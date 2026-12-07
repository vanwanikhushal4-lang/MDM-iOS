import Foundation
import UIKit

struct Invite: Equatable {
    let server: URL
    let code: String

    init(_ text: String) throws {
        let cleaned = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard var parts = URLComponents(string: cleaned), parts.path == "/enroll",
              parts.fragment == nil, let items = parts.queryItems, items.count == 1,
              let item = items.first, item.name == "code", let code = item.value,
              code.range(of: #"^[A-Za-z0-9_-]{43}$"#, options: .regularExpression) != nil else {
            throw AgentError.invalidInvite
        }
        parts.path = ""
        parts.query = nil
        guard let origin = parts.url, Session.isOrigin(origin) else { throw AgentError.invalidInvite }
        self.server = origin
        self.code = code
    }
}

struct Session: Codable, Equatable, Sendable {
    let server: URL
    let token: String
    var profileURL: URL?

    static func isOrigin(_ url: URL) -> Bool {
        url.scheme == "https" && url.host?.isEmpty == false && url.user == nil && url.password == nil &&
        (url.path.isEmpty || url.path == "/") && url.query == nil && url.fragment == nil
    }

    static func sameOrigin(_ lhs: URL, _ rhs: URL) -> Bool {
        lhs.scheme == "https" && lhs.scheme == rhs.scheme && lhs.user == nil && lhs.password == nil &&
        lhs.host?.lowercased() == rhs.host?.lowercased() && (lhs.port ?? 443) == (rhs.port ?? 443)
    }

    static func managedConfiguration() -> Self? {
        guard let values = UserDefaults.standard.dictionary(forKey: "com.apple.configuration.managed"),
              let address = values["serverURL"] as? String, let origin = URL(string: address), isOrigin(origin),
              let token = values["agentToken"] as? String,
              token.range(of: #"^[A-Za-z0-9_-]{43}$"#, options: .regularExpression) != nil else { return nil }
        return Session(server: origin, token: token, profileURL: nil)
    }
}

struct EnrollmentReceipt: Decodable {
    let token: String
    let profileURL: URL?
    let status: DeviceStatus
}

struct WorkAccess: Codable, Sendable {
    let enabled: Bool
    let commandID: String
    let state: String
}

enum WorkMailAction: String {
    case status, acknowledge, start, finish, disconnect, inbox, message, attachment
    case pinSetup = "pin-setup", pinUnlock = "pin-unlock"
}

struct WorkMailRequest: Encodable, Sendable {
    var revision: String?
    var state: String?
    var proof: String?
    var pin: String?
    var key: String?
    var offset: Int?
    var messageID: String?
    var attachmentID: String?
}

struct WorkMailStatus: Codable, Equatable, Sendable {
    let enabled: Bool
    let connected: Bool
    let account: String?
    let revision: String?
    let pinRequired: Bool
    let pinSet: Bool
    let revokedAt: String?
    let needsConfirmation: Bool?
}

struct WorkApp: Identifiable, Codable, Equatable, Sendable {
    let id: String
    let name: String
    let openURL: URL?
}

struct InstalledWorkApp: Identifiable, Codable, Equatable, Sendable {
    let bundleID: String
    let name: String
    let openURL: URL?
    let iconURL: URL?

    var id: String { bundleID }
}

struct DeviceStatus: Codable, Sendable {
    enum Enrollment: String, Codable, Sendable {
        case pending, enrolled, paired, retired
    }

    let deviceID: String
    let label: String
    let organization: String
    let enrollment: Enrollment
    let enrollmentType: String?
    let agentOnly: Bool?
    let workAccess: WorkAccess?
    let workMail: WorkMailStatus?
    let installedWorkApps: [InstalledWorkApp]?
    let assignedWorkApps: [WorkApp]?
    let workAppRevision: String?
#if VELOX_WORK_FOCUS
    let workFocusDemoAvailable: Bool?
    let workFocusCommand: WorkFocusCommand?
    var fleetPolicy: FleetAppPolicy? = nil
#endif
    let lastCheckIn: Date?
    let model: String?
    let osVersion: String?
    let supervised: Bool?
    let passcode: Bool?
    let passcodeCompliant: Bool?
    let profileCount: Int?
    let catalog: [CatalogApp]
    let resources: [ResourceLink]
    let support: ResourceLink?
    let canShareLocation: Bool?
    let lastLocationShare: Date?
    let inbox: [Message]

    var unread: Int { inbox.filter { $0.readAt == nil }.count }
    var isWorkEnrollment: Bool { enrollmentType == "user" || enrollmentType == "account-device" }
    var isAgentOnly: Bool { agentOnly == true }
    var isConnected: Bool { enrollment == .enrolled || enrollment == .paired }
    var workAccessEnabled: Bool { workAccess?.enabled ?? true }
}

struct CatalogApp: Identifiable, Codable, Sendable {
    let id: String
    let name: String
    let subtitle: String?
    let openURL: URL?
}

struct ResourceLink: Codable, Sendable {
    let id: String?
    let title: String
    let url: URL
    let subtitle: String?
}

struct LocationReport: Encodable, Sendable {
    let latitude: Double
    let longitude: Double
    let accuracy: Double
}

struct Message: Identifiable, Codable, Sendable {
    let id: String
    let title: String
    let body: String
    let created: Date
    let readAt: Date?
    let replies: [Reply]
}

struct Reply: Identifiable, Codable, Sendable {
    let id: String
    let body: String
    let created: Date
}

struct DeviceReport: Encodable, Sendable {
    let model: String
    let osVersion: String
    let appVersion: String
    let battery: Double?
#if VELOX_WORK_FOCUS
    let workFocus: WorkFocusReport
#endif

    @MainActor static func current(workFocusCommandID: String? = nil, fleetRevision: String? = nil) -> Self {
        let device = UIDevice.current
        device.isBatteryMonitoringEnabled = true
        let battery = device.batteryLevel >= 0 ? Double(device.batteryLevel) : nil
        let appVersion = Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "1"
#if VELOX_WORK_FOCUS
        return .init(model: device.model, osVersion: device.systemVersion, appVersion: appVersion,
                     battery: battery, workFocus: WorkFocusSettings.report(commandID: workFocusCommandID, fleetRevision: fleetRevision))
#else
        return .init(
            model: device.model, osVersion: device.systemVersion,
            appVersion: appVersion,
            battery: battery
        )
#endif
    }
}

enum AgentError: LocalizedError {
    case invalidInvite
    case invalidResponse
    case storage(OSStatus)
    case server(Int, String)
    case sessionChanged
    case network

    var errorDescription: String? {
        switch self {
        case .invalidInvite: "Paste the complete HTTPS enrollment link provided by your IT team."
        case .invalidResponse: "The server returned a response the app could not read."
        case .storage: "The agent could not save its connection in Keychain."
        case .server(_, let reason): reason
        case .sessionChanged: "The agent connection changed. Please try again."
        case .network: "Couldn’t reach the management service. Check your network and try again."
        }
    }
}
