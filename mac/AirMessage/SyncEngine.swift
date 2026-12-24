import AirMessageCore
import Foundation

enum SyncStatus: Equatable, Sendable {
    case connecting
    case needsAccess
    case online(history: Double)
    case offline(String)
    case unauthorized
}

/// Keeps the server up to date and carries out what it asks for.
actor SyncEngine {
    private let server: Server
    private let report: @Sendable (SyncStatus) -> Void
    private let defaults = UserDefaults.standard

    private var database: ChatDatabase?
    private var sentChats: Set<Chat> = []
    private var sentHandles: [String: Handle] = [:]
    /// Fingerprints of recent messages, so edits, receipts and unsends are noticed.
    private var recent: [String: Int] = [:]
    private var contactsChecked = Date.distantPast

    private static let pageSize = 300
    private static let recentSize = 300

    init(server: Server, report: @escaping @Sendable (SyncStatus) -> Void) {
        self.server = server
        self.report = report
    }

    /// Progress survives restarts, but a newly linked server starts from scratch.
    static func forgetProgress() {
        for key in ["newestRow", "historyRow", "historyTotal", "handledSends"] { UserDefaults.standard.removeObject(forKey: key) }
    }

    func run() async {
        var failures = 0
        while !Task.isCancelled {
            if database == nil {
                do { database = try ChatDatabase() } catch {
                    report(.needsAccess)
                    try? await Task.sleep(for: .seconds(2))
                    continue
                }
            }
            report(.connecting)
            let started = Date.now
            do {
                try await connection()
            } catch ServerError.unauthorized {
                return report(.unauthorized)
            } catch {
                if Task.isCancelled { return }
                report(.offline(error.localizedDescription))
            }
            failures = Date.now.timeIntervalSince(started) > 60 ? 0 : failures + 1
            try? await Task.sleep(for: .seconds(min(60, pow(2, Double(failures)))))
        }
    }

    private func connection() async throws {
        let socket = server.socket()
        socket.maximumMessageSize = 4 * 1024 * 1024
        socket.resume()
        defer { socket.cancel(with: .goingAway, reason: nil) }
        do {
            try await say(["type": "hello", "info": ["macos": ProcessInfo.processInfo.operatingSystemVersionString.replacing(#/^Version | \(.*$/#, with: ""),
                                                     "version": Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? ""]], on: socket)
        } catch {
            if (socket.response as? HTTPURLResponse)?.statusCode == 401 { throw ServerError.unauthorized }
            throw error
        }
        let (jobs, queue) = AsyncStream.makeStream(of: SendJob.self)
        try await withThrowingTaskGroup(of: Void.self) { group in
            group.addTask { try await self.listen(to: socket, queue: queue) }
            group.addTask { for await job in jobs { await self.perform(job, on: socket) } }
            group.addTask { try await self.watch() }
            group.addTask {
                // A sleeping Mac or a dropped network can leave the socket looking open. A ping finds out.
                while true {
                    try await Task.sleep(for: .seconds(25))
                    try await Self.ping(socket)
                }
            }
            defer { group.cancelAll(); queue.finish(); socket.cancel(with: .goingAway, reason: nil) }
            try await group.next()
        }
    }

    private static func ping(_ socket: URLSessionWebSocketTask) async throws {
        try await withThrowingTaskGroup(of: Void.self) { group in
            group.addTask {
                try await withCheckedThrowingContinuation { (done: CheckedContinuation<Void, Error>) in
                    let once = Once(done)
                    socket.sendPing { once.finish($0) }
                    DispatchQueue.global().asyncAfter(deadline: .now() + 15) { once.finish(URLError(.timedOut)) }
                }
            }
            try await group.next()
        }
    }

    // MARK: - From the server

    private struct Command: Decodable { let type: String; let guid: String? }

    private func listen(to socket: URLSessionWebSocketTask, queue: AsyncStream<SendJob>.Continuation) async throws {
        while true {
            let data: Data = switch try await socket.receive() {
            case .string(let s): Data(s.utf8)
            case .data(let d): d
            @unknown default: Data()
            }
            guard let command = try? JSONDecoder().decode(Command.self, from: data) else { continue }
            if command.type == "send", let job = try? JSONDecoder().decode(SendJob.self, from: data) {
                queue.yield(job)
            } else if command.type == "attachment", let guid = command.guid {
                Task { await self.upload(guid, on: socket) }
            }
        }
    }

    private func say(_ message: [String: Any], on socket: URLSessionWebSocketTask) async throws {
        let data = try JSONSerialization.data(withJSONObject: message)
        try await socket.send(.string(String(decoding: data, as: UTF8.self)))
    }

    /// Results by send ID. An empty string means sent, anything else is what went wrong.
    private var handled: [String: String] {
        get { defaults.dictionary(forKey: "handledSends") as? [String: String] ?? [:] }
        set { defaults.set(newValue.count > 1000 ? [:] : newValue, forKey: "handledSends") }
    }

    private func perform(_ job: SendJob, on socket: URLSessionWebSocketTask) async {
        var result = handled[job.id]
        if result == nil {
            // Recorded before sending. If the app quits midway, it reports doubt rather than texting someone twice.
            handled[job.id] = "AirMessage closed while sending. Check the conversation before trying again"
            do {
                try await Messenger.send(job, server: server)
                result = ""
            } catch {
                result = error.localizedDescription
            }
            handled[job.id] = result
        }
        try? await say(["type": "ack", "id": job.id, "ok": result == "", "error": result ?? ""], on: socket)
    }

    private func upload(_ guid: String, on socket: URLSessionWebSocketTask) async {
        do {
            guard let found = try database?.attachment(guid: guid) else { throw ServerError.rejected(0, "That file isn't on your Mac") }
            guard FileManager.default.isReadableFile(atPath: found.url.path) else { throw ServerError.rejected(0, "That file is still in iCloud. Open it once in Messages on your Mac") }
            let output = await Media.prepare(found.url, name: found.info.name, mime: found.info.mime)
            defer { if output.temporary { try? FileManager.default.removeItem(at: output.url) } }
            let size = try output.url.resourceValues(forKeys: [.fileSizeKey]).fileSize ?? 0
            guard size <= 100 * 1024 * 1024 else { throw ServerError.rejected(0, "That file is over 100 MB. Open it on your Mac") }
            try await server.upload(attachment: guid, file: output.url, name: output.name, mime: output.mime)
        } catch {
            try? await say(["type": "attachment-failed", "guid": guid, "error": error.localizedDescription], on: socket)
        }
    }

    // MARK: - To the server

    private func watch() async throws {
        guard let database else { return }
        // A fresh connection may be to a server that missed something, so recheck everything recent.
        recent = [:]
        sentChats = []
        sentHandles = [:]
        contactsChecked = .distantPast
        if defaults.object(forKey: "newestRow") == nil {
            let newest = try database.newestRow()
            defaults.set(newest, forKey: "newestRow")
            defaults.set(newest + 1, forKey: "historyRow")
            defaults.set(newest + 1, forKey: "historyTotal")
        }
        var version = -1
        while !Task.isCancelled {
            let now = try database.dataVersion()
            if now != version {
                try await pushPeople(database)
                try await pushNew(database)
                try await pushChanges(database)
                version = now
            } else if Date.now.timeIntervalSince(contactsChecked) > 600 {
                try await pushPeople(database)
            }
            report(.online(history: history))
            // History loads a page at a time between checks, so new messages never wait behind it.
            if try await !pushHistory(database) { try await Task.sleep(for: .seconds(1)) }
        }
    }

    private var history: Double {
        let total = defaults.integer(forKey: "historyTotal")
        return total > 1 ? 1 - Double(max(0, defaults.integer(forKey: "historyRow") - 1)) / Double(total - 1) : 1
    }

    private func pushPeople(_ db: ChatDatabase) async throws {
        let ids = try db.handles()
        if Date.now.timeIntervalSince(contactsChecked) > 600 || ids.contains(where: { sentHandles[$0] == nil }) {
            contactsChecked = .now
            let changed = AddressBook.handles(for: ids).filter { sentHandles[$0.id] != $0 }
            for start in stride(from: 0, to: changed.count, by: 50) {
                let page = Array(changed[start..<min(start + 50, changed.count)])
                try await server.post("/api/mac/ingest", Batch(handles: page))
                for h in page { sentHandles[h.id] = h }
            }
        }
        let chats = try db.chats().filter { !sentChats.contains($0) }
        if !chats.isEmpty {
            try await server.post("/api/mac/ingest", Batch(chats: chats))
            sentChats.formUnion(chats)
        }
    }

    private func pushNew(_ db: ChatDatabase) async throws {
        while true {
            let rows = try db.messages(after: defaults.integer(forKey: "newestRow"), limit: Self.pageSize)
            guard let last = rows.last else { return }
            try await server.post("/api/mac/ingest", Batch(messages: rows.map(\.message)))
            for r in rows { recent[r.message.guid] = r.message.hashValue }
            defaults.set(last.row, forKey: "newestRow")
        }
    }

    /// Also catches a message whose conversation wasn't filled in yet when its row first appeared.
    private func pushChanges(_ db: ChatDatabase) async throws {
        let rows = try db.messages(before: Int.max, limit: Self.recentSize).map(\.message)
        let changed = rows.filter { recent[$0.guid] != $0.hashValue }
        if !changed.isEmpty { try await server.post("/api/mac/ingest", Batch(messages: changed.reversed())) }
        recent = Dictionary(rows.map { ($0.guid, $0.hashValue) }, uniquingKeysWith: { $1 })
    }

    /// Sends one page of older messages. Returns false once there's nothing left.
    private func pushHistory(_ db: ChatDatabase) async throws -> Bool {
        let from = defaults.integer(forKey: "historyRow")
        guard from > 1 else { return false }
        let rows = try db.messages(before: from, limit: Self.pageSize)
        let next = rows.last?.row ?? 0
        defaults.set(next, forKey: "historyRow")
        let progress = history
        do {
            try await server.post("/api/mac/ingest", Batch(messages: rows.map(\.message), backfill: true, progress: progress))
        } catch {
            defaults.set(from, forKey: "historyRow")
            throw error
        }
        return true
    }
}

/// Resumes a continuation once, whichever of several callbacks gets there first.
private final class Once: @unchecked Sendable {
    private let lock = NSLock()
    private var continuation: CheckedContinuation<Void, Error>?
    init(_ c: CheckedContinuation<Void, Error>) { continuation = c }
    func finish(_ error: Error?) {
        let c = lock.withLock { defer { continuation = nil }; return continuation }
        if let error { c?.resume(throwing: error) } else { c?.resume() }
    }
}
