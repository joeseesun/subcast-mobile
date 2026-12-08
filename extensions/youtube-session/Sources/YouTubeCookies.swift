import Foundation

enum YouTubeCookies {
    private static let loginNames: Set<String> = ["SID", "__Secure-1PSID", "__Secure-3PSID"]
    private static let nameCharacters = CharacterSet(
        charactersIn: "!#$%&'*+-.^_`|~0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"
    )

    static func header(from cookies: [[String: Any]], now: Date) -> String? {
        guard !cookies.isEmpty, cookies.count <= 512 else { return nil }
        var pairs: [String] = []
        var hasLogin = false
        for cookie in cookies {
            guard let domain = cookie["domain"] as? String,
                  validDomain(domain),
                  cookie["path"] as? String == "/",
                  let name = cookie["name"] as? String,
                  !name.isEmpty,
                  name.unicodeScalars.allSatisfy({ nameCharacters.contains($0) }),
                  let value = cookie["value"] as? String,
                  value.utf8.allSatisfy({
                      $0 >= 0x21 && $0 <= 0x7e && ![0x22, 0x2c, 0x3b, 0x5c].contains($0)
                  }) else { return nil }
            if let expiration = cookie["expirationDate"] {
                guard let seconds = expiration as? Double, seconds.isFinite else { return nil }
                if seconds <= now.timeIntervalSince1970 { continue }
            }
            pairs.append("\(name)=\(value)")
            hasLogin = hasLogin || (loginNames.contains(name) && !value.isEmpty)
        }
        guard hasLogin else { return nil }
        let header = pairs.joined(separator: "; ")
        return header.utf8.count <= 65_536 ? header : nil
    }

    private static func validDomain(_ rawDomain: String) -> Bool {
        let domain = rawDomain.lowercased()
        let normalized = domain.hasPrefix(".") ? String(domain.dropFirst()) : domain
        return normalized == "youtube.com" || normalized == "www.youtube.com"
    }
}
