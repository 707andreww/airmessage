import AirMessageCore
import Contacts
import CryptoKit
import Foundation

enum SyncStatus: Equatable, Sendable {
    case connecting
    case needsAccess
    case online(Double)
    case offline(String)
    case unauthorized
}

/// Keeps the server up to date and carries out what it asks for.
actor SyncEngine {
    private let server: Server
    private let report: @Sendable (SyncStatus) -> Void
    private let defaults = UserDefaults.standard

    private var database: ChatDatabase?
    /// Fingerprints of what the server already has, kept between launches so reconnecting doesn't resend everything.
    private var sentChats: [String: String]
    private var sentNames: [String: String]
    private var sentPhotos: [String: String]
    /// One open conversation can ask for a load at a time.
    private var opening: Set<String> = []
    /// Fingerprints of recent messages, so edits, receipts and unsends are noticed.
    private var recent: [String: Int] = [:]
    private var contactsChecked = Date.distantPast

    private static let pageSize = 300
    private static let recentSize = 300
    /// How much of each conversation the server keeps until you open it.
    private static let preview = 5

    init(server: Server, report: @escaping @Sendable (SyncStatus) -> Void) {
        self.server = server
        self.report = report
        func saved(_ key: String) -> [String: String] { UserDefaults.standard.dictionary(forKey: key) as? [String: String] ?? [:] }
        sentChats = saved("sentChats")
        sentNames = saved("sentNames")
        sentPhotos = saved("sentPhotos")
    }

    /// Progress survives restarts, but a newly linked or cleared server starts from scratch.
    static func forgetProgress() {
        for key in ["newestRow", "previewed", "sentChats", "sentNames", "sentPhotos"] { UserDefaults.standard.removeObject(forKey: key) }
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
        // The server answered, so this Mac is connected. Copying carries on in the background.
        report(.online(progress))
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

    private struct Command: Decodable { let type: String; let guid: String?; let chat: String?; let id: String?; let q: String? }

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
            } else if command.type == "open", let chat = command.chat {
                Task { await self.open(chat, on: socket) }
            } else if command.type == "search", let id = command.id, let q = command.q {
                Task.detached { [server] in
                    // Its own connection, so a long search never holds up syncing.
                    struct Results: Encodable { let id: String; let hits: [Hit] }
                    let hits = (try? ChatDatabase().search(q, limit: 60)) ?? []
                    _ = try? await server.post("/api/mac/results", Results(id: id, hits: hits))
                }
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

    /// Sends a whole conversation, newest first, so the part you're looking at arrives in the first page.
    private func open(_ chat: String, on socket: URLSessionWebSocketTask) async {
        guard let database, opening.insert(chat).inserted else { return }
        defer { opening.remove(chat) }
        do {
            guard let rows = try database.conversations().first(where: { $0.id == chat })?.rows else {
                throw ServerError.rejected(0, "That conversation isn't on your Mac anymore")
            }
            var offset = 0, size = 80
            while true {
                let page = try database.messages(in: rows, skipping: offset, limit: size)
                let done = page.count < size
                guard try await server.ingest(Batch(messages: page, load: .init(chat: chat, done: done))), !done else { return }
                offset += size
                size = 500
            }
        } catch {
            try? await say(["type": "open-failed", "chat": chat, "error": error.localizedDescription], on: socket)
        }
    }

    // MARK: - To the server

    /// How much of the first copy is done, from 0 to 1.
    private var progress: Double = UserDefaults.standard.bool(forKey: "previewed") ? 1 : 0 {
        didSet { report(.online(progress)) }
    }

    private func watch() async throws {
        guard let database else { return }
        if defaults.object(forKey: "newestRow") == nil { defaults.set(try database.newestRow(), forKey: "newestRow") }
        if !defaults.bool(forKey: "previewed") {
            progress = 0
            try await pushNames(database)
            try await pushChats(database)
            try await pushPreviews(database)
        }
        var version = -1, peopleChecked = Date.distantPast, strangers = false
        var allowed = CNContactStore.authorizationStatus(for: .contacts)
        while !Task.isCancelled {
            let now = try database.dataVersion()
            if now != version {
                // Messages first. They're what you're waiting for.
                try await pushNew(database)
                try await pushChanges(database)
                try await pushChats(database)
                strangers = try database.handles().contains { sentNames[$0] == nil }
                version = now
            }
            let access = CNContactStore.authorizationStatus(for: .contacts)
            if strangers || access != allowed || Date.now.timeIntervalSince(peopleChecked) > 600 {
                (peopleChecked, allowed, strangers) = (.now, access, false)
                try await pushNames(database)
                try await pushPhotos(database)
            }
            try await Task.sleep(for: .seconds(1))
        }
    }

    private func pushNames(_ db: ChatDatabase) async throws {
        let people = AddressBook.people(for: try db.handles()).map { Handle(id: $0.id, name: $0.name, avatar: nil, avatarVersion: $0.photoVersion) }
        let changed = people.filter { sentNames[$0.id] != Self.fingerprint($0) }
        for start in stride(from: 0, to: changed.count, by: 1000) {
            let page = changed[start..<min(start + 1000, changed.count)]
            try await server.ingest(Batch(handles: Array(page)))
            for h in page { sentNames[h.id] = Self.fingerprint(h) }
            defaults.set(sentNames, forKey: "sentNames")
        }
    }

    /// Photos are the bulk of an address book, so they go last and in small batches.
    private func pushPhotos(_ db: ChatDatabase) async throws {
        let changed = AddressBook.people(for: try db.handles()).filter { $0.photo != nil && sentPhotos[$0.id] != $0.photoVersion }
        for start in stride(from: 0, to: changed.count, by: 40) {
            let page = changed[start..<min(start + 40, changed.count)]
            try await server.ingest(Batch(handles: page.map { Handle(id: $0.id, name: $0.name, avatar: $0.photo.flatMap(Media.avatar)?.base64EncodedString(), avatarVersion: $0.photoVersion) }))
            for p in page { sentPhotos[p.id] = p.photoVersion }
            defaults.set(sentPhotos, forKey: "sentPhotos")
        }
    }

    private func pushChats(_ db: ChatDatabase) async throws {
        let changed = try db.chats().filter { sentChats[$0.id] != Self.fingerprint($0) }
        for start in stride(from: 0, to: changed.count, by: 500) {
            let page = Array(changed[start..<min(start + 500, changed.count)])
            try await server.ingest(Batch(chats: page))
            for c in page { sentChats[c.id] = Self.fingerprint(c) }
            defaults.set(sentChats, forKey: "sentChats")
        }
    }

    /// The last few messages of every conversation, most recent conversations first.
    private func pushPreviews(_ db: ChatDatabase) async throws {
        let all = try db.conversations()
        for start in stride(from: 0, to: all.count, by: 60) {
            let end = min(start + 60, all.count)
            let messages = try all[start..<end].flatMap { try db.latest(in: $0.rows, count: Self.preview) }
            let part = Double(end) / Double(all.count)
            try await server.ingest(Batch(messages: messages, backfill: true, progress: part))
            progress = part
        }
        defaults.set(true, forKey: "previewed")
        progress = 1
    }

    private func pushNew(_ db: ChatDatabase) async throws {
        while true {
            let rows = try db.messages(after: defaults.integer(forKey: "newestRow"), limit: Self.pageSize)
            guard let last = rows.last else { return }
            // A message in a brand new conversation needs that conversation to exist first.
            if rows.contains(where: { sentChats[$0.message.chatId] == nil }) { try await pushChats(db) }
            try await server.ingest(Batch(messages: rows.map(\.message)))
            for r in rows { recent[r.message.guid] = r.message.hashValue }
            defaults.set(last.row, forKey: "newestRow")
        }
    }

    /// Also catches a message whose conversation wasn't filled in yet when its row first appeared.
    private func pushChanges(_ db: ChatDatabase) async throws {
        let rows = try db.messages(before: Int.max, limit: Self.recentSize).map(\.message)
        let changed = rows.filter { recent[$0.guid] != $0.hashValue }
        if !changed.isEmpty { try await server.ingest(Batch(messages: changed.reversed())) }
        recent = Dictionary(rows.map { ($0.guid, $0.hashValue) }, uniquingKeysWith: { $1 })
    }

    /// Swift's own hashes change with every launch, so saved ones need a real digest.
    private static func fingerprint(_ value: some Encodable) -> String {
        let encoder = JSONEncoder()
        encoder.outputFormatting = .sortedKeys
        return SHA256.hash(data: (try? encoder.encode(value)) ?? Data()).prefix(8).map { String(format: "%02x", $0) }.joined()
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
