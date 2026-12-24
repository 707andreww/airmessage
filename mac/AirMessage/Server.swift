import AirMessageCore
import Foundation

enum ServerError: LocalizedError {
    case unauthorized
    case rejected(Int, String)

    var errorDescription: String? {
        switch self {
        case .unauthorized: "This Mac isn't authorized anymore. Connect it again."
        case .rejected(_, let message): message
        }
    }
}

struct Batch: Encodable {
    var chats: [Chat]?
    var handles: [Handle]?
    var messages: [Message]?
    var backfill: Bool?
    var progress: Double?
    var load: Load?
    struct Load: Encodable { let chat: String; let done: Bool }
}

/// Talks to the AirMessage server on behalf of this Mac.
struct Server: Sendable {
    let base: URL
    var token: String?
    static let session: URLSession = {
        let c = URLSessionConfiguration.ephemeral
        c.timeoutIntervalForRequest = 60
        c.waitsForConnectivity = false
        return URLSession(configuration: c)
    }()

    func request(_ path: String, method: String = "GET") -> URLRequest {
        var r = URLRequest(url: URL(string: base.absoluteString + path)!)
        r.httpMethod = method
        if let token { r.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
        return r
    }

    @discardableResult
    func post<T: Encodable>(_ path: String, _ body: T) async throws -> Data {
        var r = request(path, method: "POST")
        r.setValue("application/json", forHTTPHeaderField: "Content-Type")
        let (data, response) = try await Self.session.upload(for: r, from: JSONEncoder().encode(body))
        try Self.check(response, data)
        return data
    }

    /// Sends a batch. Returns false when the server has run out of room.
    @discardableResult
    func ingest(_ batch: Batch) async throws -> Bool {
        struct Answer: Decodable { let stop: Bool? }
        return try await JSONDecoder().decode(Answer.self, from: post("/api/mac/ingest", batch)).stop != true
    }

    func upload(attachment guid: String, file: URL, name: String, mime: String) async throws {
        var r = request("/api/mac/attachments/\(Self.escape(guid))", method: "PUT")
        r.setValue("application/octet-stream", forHTTPHeaderField: "Content-Type")
        r.setValue(Self.escape(name), forHTTPHeaderField: "X-Name")
        r.setValue(Self.escape(mime), forHTTPHeaderField: "X-Mime")
        let (data, response) = try await Self.session.upload(for: r, fromFile: file)
        try Self.check(response, data)
    }

    func download(outgoing id: String, to destination: URL) async throws {
        let (tmp, response) = try await Self.session.download(for: request("/api/mac/outgoing/\(Self.escape(id))"))
        try Self.check(response, Data())
        try FileManager.default.moveItem(at: tmp, to: destination)
    }

    func socket() -> URLSessionWebSocketTask {
        var r = request("/api/mac/ws")
        var parts = URLComponents(url: r.url!, resolvingAgainstBaseURL: false)!
        parts.scheme = parts.scheme == "http" ? "ws" : "wss"
        r.url = parts.url
        return Self.session.webSocketTask(with: r)
    }

    static func escape(_ s: String) -> String {
        s.addingPercentEncoding(withAllowedCharacters: .alphanumerics.intersection(CharacterSet(charactersIn: "\u{0}"..."\u{7F}"))) ?? ""
    }

    private static func check(_ response: URLResponse, _ data: Data) throws {
        let code = (response as? HTTPURLResponse)?.statusCode ?? 0
        if code == 401 { throw ServerError.unauthorized }
        guard (200..<300).contains(code) else {
            let message = (try? JSONDecoder().decode([String: String].self, from: data))?["error"]
            throw ServerError.rejected(code, message ?? "The server answered with an error (\(code)).")
        }
    }
}
