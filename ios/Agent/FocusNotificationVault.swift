#if VELOX_WORK_FOCUS_NOTICE
import FamilyControls
import Foundation
import ManagedSettings
import Security

struct FocusNotificationState: Codable {
    let session: Session
    let consent: String
    let deviceID: String
    let revision: String?
    let selection: FamilyActivitySelection
    var installedApps: [String: ApplicationToken]? = nil
    var fleetAppControlAllowed: Bool? = nil
}

enum FocusNotificationVault {
    private static var query: [String: Any]? {
        guard let group = Bundle.main.object(forInfoDictionaryKey: "VeloxFocusKeychainGroup") as? String,
              !group.isEmpty else { return nil }
        return [kSecClass as String: kSecClassGenericPassword,
                kSecAttrService as String: "com.velox.mdm.agent.focus-notification",
                kSecAttrAccount as String: "device",
                kSecAttrAccessGroup as String: group]
    }

    static func read() -> FocusNotificationState? {
        guard var query else { return nil }
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var match: CFTypeRef?
        guard SecItemCopyMatching(query as CFDictionary, &match) == errSecSuccess,
              let data = match as? Data else { return nil }
        return try? JSONDecoder().decode(FocusNotificationState.self, from: data)
    }

    static func save(_ state: FocusNotificationState) -> Bool {
        guard var query, let data = try? JSONEncoder().encode(state) else { return false }
        let result = SecItemUpdate(query as CFDictionary, [kSecValueData: data] as CFDictionary)
        guard result == errSecItemNotFound else { return result == errSecSuccess }
        query[kSecValueData as String] = data
        query[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        return SecItemAdd(query as CFDictionary, nil) == errSecSuccess
    }

    static func clear() {
        if let query { SecItemDelete(query as CFDictionary) }
    }
}
#endif
