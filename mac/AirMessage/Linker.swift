import AppKit
import AuthenticationServices
import CryptoKit

/// Links this Mac: opens Google sign-in, waits for the Authorize click, then trades the one-time code for a token.
@MainActor
final class Linker: NSObject, ASWebAuthenticationPresentationContextProviding {
    private var session: ASWebAuthenticationSession?

    func link(to base: URL) async throws -> String {
        let verifier = Self.random(), state = Self.random()
        let challenge = Self.base64url(Data(SHA256.hash(data: Data(verifier.utf8))))
        var parts = URLComponents(url: base.appending(path: "auth/mac"), resolvingAgainstBaseURL: false)!
        parts.queryItems = [
            .init(name: "challenge", value: challenge),
            .init(name: "name", value: String((Host.current().localizedName ?? "Mac").prefix(100))),
            .init(name: "state", value: state),
        ]
        let callback: URL = try await withCheckedThrowingContinuation { done in
            let session = ASWebAuthenticationSession(url: parts.url!, callback: .customScheme("airmessage")) { url, error in
                if let url { done.resume(returning: url) } else { done.resume(throwing: error ?? CancellationError()) }
            }
            session.presentationContextProvider = self
            self.session = session
            session.start()
        }
        session = nil
        let items = URLComponents(url: callback, resolvingAgainstBaseURL: false)?.queryItems ?? []
        func value(_ name: String) -> String? { items.first { $0.name == name }?.value }
        guard value("state") == state, let code = value("code") else {
            throw ServerError.rejected(0, "That sign-in didn't match this request. Try again.")
        }
        struct Reply: Decodable { let token: String }
        let data = try await Server(base: base).post("/api/mac/token", ["code": code, "verifier": verifier])
        return try JSONDecoder().decode(Reply.self, from: data).token
    }

    nonisolated func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
        MainActor.assumeIsolated { NSApp.keyWindow ?? NSApp.windows.first ?? ASPresentationAnchor() }
    }

    private static func random() -> String { base64url(SymmetricKey(size: .bits256).withUnsafeBytes { Data($0) }) }
    private static func base64url(_ d: Data) -> String {
        d.base64EncodedString().replacing("+", with: "-").replacing("/", with: "_").replacing("=", with: "")
    }
}

/// Keeps the server token in the login keychain.
enum TokenStore {
    private static let query: [CFString: Any] = [kSecClass: kSecClassGenericPassword, kSecAttrService: "site.707andreww.airmessage", kSecAttrAccount: "device-token"]

    static func load() -> String? {
        var item: CFTypeRef?
        let q = query.merging([kSecReturnData: true, kSecMatchLimit: kSecMatchLimitOne]) { $1 }
        guard SecItemCopyMatching(q as CFDictionary, &item) == errSecSuccess, let data = item as? Data else { return nil }
        return String(decoding: data, as: UTF8.self)
    }

    static func save(_ token: String?) throws {
        SecItemDelete(query as CFDictionary)
        guard let token else { return }
        let status = SecItemAdd(query.merging([kSecValueData: Data(token.utf8)]) { $1 } as CFDictionary, nil)
        guard status == errSecSuccess else {
            throw ServerError.rejected(0, "The keychain wouldn't save the sign-in: \(SecCopyErrorMessageString(status, nil) as String? ?? "error \(status)").")
        }
    }
}
