import Foundation
import SafariServices
import Security
import os

final class SafariWebExtensionHandler: NSObject, NSExtensionRequestHandling {
    private let logger = Logger(subsystem: "ai.qiaomu.subcast", category: "youtube-session")

    func beginRequest(with context: NSExtensionContext) {
        guard context.inputItems.count == 1,
              let request = context.inputItems.first as? NSExtensionItem,
              let message = request.userInfo?[SFExtensionMessageKey] as? [String: Any],
              message["action"] as? String == "connect",
              let cookies = message["cookies"] as? [[String: Any]],
              let cookieHeader = YouTubeCookies.header(from: cookies, now: Date()) else {
            reject(context, code: 1)
            return
        }
        guard let group = Bundle.main.object(
            forInfoDictionaryKey: "SubCastKeychainAccessGroup"
        ) as? String, !group.isEmpty, !group.contains("$(") else {
            reject(context, code: 2)
            return
        }
        let importedAt = ISO8601DateFormatter().string(from: Date())
        let data = try! JSONEncoder().encode(
            SessionRecord(cookieHeader: cookieHeader, importedAt: importedAt)
        )
        let status = store(data, accessGroup: group)
        guard status == errSecSuccess else {
            logger.error("Keychain write failed; OSStatus: \(status, privacy: .public)")
            reject(context, code: 3)
            return
        }
        logger.info("YouTube session saved in the local Keychain")
        let response = NSExtensionItem()
        response.userInfo = [
            SFExtensionMessageKey: ["connected": true, "importedAt": importedAt]
        ]
        context.completeRequest(returningItems: [response], completionHandler: nil)
    }

    private func store(_ data: Data, accessGroup: String) -> OSStatus {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: "ai.qiaomu.subcast",
            kSecAttrAccount as String: "youtube-session",
            kSecAttrAccessGroup as String: accessGroup,
            kSecAttrSynchronizable as String: false
        ]
        let attributes: [String: Any] = [
            kSecValueData as String: data,
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        ]
        let status = SecItemUpdate(query as CFDictionary, attributes as CFDictionary)
        if status == errSecItemNotFound {
            return SecItemAdd(query.merging(attributes) { _, updated in updated } as CFDictionary, nil)
        }
        return status
    }

    private func reject(_ context: NSExtensionContext, code: Int) {
        logger.error("YouTube session import rejected; stage: \(code, privacy: .public)")
        context.cancelRequest(withError: NSError(
            domain: "ai.qiaomu.subcast.youtube-session",
            code: code,
            userInfo: [NSLocalizedDescriptionKey: "Unable to connect SubCast."]
        ))
    }

    private struct SessionRecord: Encodable {
        let cookieHeader: String
        let importedAt: String
    }
}
