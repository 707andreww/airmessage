import Foundation
import SQLite3

public struct DatabaseError: Error, LocalizedError {
    public let code: Int32
    public let message: String
    public var errorDescription: String? { message }
}

/// Read-only access to the Messages database. Not thread-safe: keep each instance on one actor.
public final class ChatDatabase {
    public static let defaultURL: URL = {
        #if DEBUG
        if let path = ProcessInfo.processInfo.environment["AIRMESSAGE_DB"] { return URL(filePath: path) }
        #endif
        return FileManager.default.homeDirectoryForCurrentUser.appending(path: "Library/Messages/chat.db")
    }()

    private var db: OpaquePointer?
    private let messageColumns: Set<String>
    private let joinHasDate: Bool

    public init(url: URL = ChatDatabase.defaultURL) throws {
        let rc = sqlite3_open_v2(url.path, &db, SQLITE_OPEN_READONLY, nil)
        guard rc == SQLITE_OK else {
            let error = DatabaseError(code: rc, message: db.map { String(cString: sqlite3_errmsg($0)) } ?? "Couldn't open Messages")
            sqlite3_close_v2(db)
            throw error
        }
        sqlite3_busy_timeout(db, 3000)
        do {
            messageColumns = try Self.columns(of: "message", in: db)
            joinHasDate = try Self.columns(of: "chat_message_join", in: db).contains("message_date")
        } catch {
            sqlite3_close_v2(db)
            throw error
        }
    }

    deinit { sqlite3_close_v2(db) }

    /// Changes whenever another program writes to the database. Cheap enough to check every second.
    public func dataVersion() throws -> Int {
        try query("PRAGMA data_version") { $0.int(0) }.first ?? 0
    }

    public func newestRow() throws -> Int {
        try query("SELECT coalesce(max(ROWID), 0) FROM message") { $0.int(0) }.first ?? 0
    }

    public func chats() throws -> [Chat] {
        var people: [Int: [String]] = [:]
        for (chat, handle) in try query("SELECT j.chat_id, h.id FROM chat_handle_join j JOIN handle h ON h.ROWID = j.handle_id ORDER BY h.ROWID", { ($0.int(0), $0.string(1) ?? "") }) {
            let handle = Address.normalize(handle)
            if !people[chat, default: []].contains(handle) { people[chat, default: []].append(handle) }
        }
        // One person can have separate iMessage and SMS rows. Ordering by latest use makes the newest one win.
        let latest = joinHasDate ? "(SELECT max(message_date) FROM chat_message_join WHERE chat_id = c.ROWID)" : "c.ROWID"
        let replied = "EXISTS (SELECT 1 FROM chat_message_join j JOIN message m ON m.ROWID = j.message_id WHERE j.chat_id = c.ROWID AND m.is_from_me = 1)"
        let rows = try query("SELECT c.ROWID, c.guid, c.chat_identifier, c.display_name, c.style, c.service_name, \(replied) FROM chat c ORDER BY \(latest), c.ROWID") {
            r -> (Int, Chat)? in
            guard let guid = r.string(1), let identifier = r.string(2) else { return nil }
            let group = r.int(4) == 43
            return (r.int(0), Chat(id: Self.chatID(guid: guid, identifier: identifier, group: group), guid: guid,
                                   identifier: Address.normalize(identifier), name: r.string(3), isGroup: group,
                                   service: r.string(5) ?? "iMessage", participants: [], replied: r.int(6) != 0))
        }
        var result: [String: Chat] = [:]
        for case (let row, var chat)? in rows {
            chat.participants = people[row] ?? (chat.isGroup ? [] : [chat.identifier])
            chat.replied = chat.replied || result[chat.id]?.replied == true
            result[chat.id] = chat
        }
        return result.values.sorted { $0.id < $1.id }
    }

    public func handles() throws -> [String] {
        Array(Set(try query("SELECT id FROM handle") { Address.normalize($0.string(0) ?? "") })).filter { !$0.isEmpty }.sorted()
    }

    /// Messages after a row, oldest first.
    public func messages(after row: Int, limit: Int) throws -> [(row: Int, message: Message)] {
        try messages("m.ROWID > ?1 ORDER BY m.ROWID ASC LIMIT ?2", row, limit)
    }

    /// Messages before a row, newest first.
    public func messages(before row: Int, limit: Int) throws -> [(row: Int, message: Message)] {
        try messages("m.ROWID < ?1 ORDER BY m.ROWID DESC LIMIT ?2", row, limit)
    }

    /// The database rows behind each conversation, most recently used first.
    public func conversations() throws -> [(id: String, rows: [Int])] {
        let latest = joinHasDate ? "(SELECT max(message_date) FROM chat_message_join WHERE chat_id = c.ROWID)" : "c.ROWID"
        var order: [String] = [], rows: [String: [Int]] = [:]
        for case (let id, let row)? in try query("SELECT c.ROWID, c.guid, c.chat_identifier, c.style FROM chat c ORDER BY \(latest) DESC, c.ROWID DESC", { r -> (String, Int)? in
            guard let guid = r.string(1), let identifier = r.string(2) else { return nil }
            return (Self.chatID(guid: guid, identifier: identifier, group: r.int(3) == 43), r.int(0))
        }) {
            if rows[id] == nil { order.append(id) }
            rows[id, default: []].append(row)
        }
        return order.map { ($0, rows[$0]!) }
    }

    /// One page of a conversation, newest first. Returns fewer than `limit` once it reaches the beginning.
    public func messages(in chatRows: [Int], skipping offset: Int, limit: Int) throws -> [Message] {
        guard !chatRows.isEmpty else { return [] }
        let list = chatRows.map(String.init).joined(separator: ",")
        let order = joinHasDate ? "message_date DESC, message_id DESC" : "message_id DESC"
        return try messages("m.ROWID IN (SELECT message_id FROM chat_message_join WHERE chat_id IN (\(list)) ORDER BY \(order) LIMIT ?2 OFFSET ?1) ORDER BY m.date DESC, m.ROWID DESC", offset, limit).map(\.message)
    }

    /// The last few messages of a conversation, along with reactions to them.
    public func latest(in chatRows: [Int], count: Int) throws -> [Message] {
        let page = try messages(in: chatRows, skipping: 0, limit: count * 4)
        let kept = page.filter { $0.reaction == nil }.prefix(count)
        let guids = Set(kept.map(\.guid))
        return kept + page.filter { $0.reaction.map { guids.contains($0.target) } ?? false }
    }

    /// Finds text anywhere in your messages, newest first. Most text sits inside archived blobs, so SQL can't search it.
    public func search(_ text: String, limit: Int) throws -> [Hit] {
        var found: [Hit] = [], before = Int.max
        while found.count < limit {
            let page = try query("""
                SELECT m.ROWID, m.guid, m.text, CASE WHEN m.text IS NULL THEN m.attributedBody END, h.id, m.is_from_me, m.date, c.guid, c.chat_identifier, c.style
                FROM message m
                JOIN chat c ON c.ROWID = (SELECT max(chat_id) FROM chat_message_join WHERE message_id = m.ROWID)
                LEFT JOIN handle h ON h.ROWID = m.handle_id
                WHERE m.ROWID < ?1 AND m.associated_message_type = 0 AND m.item_type = 0 ORDER BY m.ROWID DESC LIMIT 4000
                """, bind: [.int(before)]) { r -> (row: Int, hit: Hit?) in
                let body = (r.string(2) ?? r.data(3).flatMap(AttributedBody.text))?.replacingOccurrences(of: "\u{FFFC}", with: "")
                guard let guid = r.string(1), let chat = r.string(7), let body, body.range(of: text, options: [.caseInsensitive, .diacriticInsensitive]) != nil else { return (r.int(0), nil) }
                return (r.int(0), Hit(guid: guid, chatId: Self.chatID(guid: chat, identifier: r.string(8) ?? chat, group: r.int(9) == 43),
                                      sender: r.string(4).map(Address.normalize), fromMe: r.int(5) != 0, text: body, date: Self.milliseconds(r.int(6)) ?? 0))
            }
            guard let last = page.last else { break }
            before = last.row
            found += page.compactMap(\.hit)
        }
        return Array(found.prefix(limit))
    }

    /// Where an attachment lives on disk. Only files Messages itself knows about can be looked up.
    public func attachment(guid: String) throws -> (url: URL, info: Attachment)? {
        try query("SELECT guid, transfer_name, mime_type, total_bytes, is_sticker, filename FROM attachment WHERE guid = ?1", bind: [.text(guid)]) { r -> (URL, Attachment)? in
            guard let path = r.string(5), let info = Self.attachment(r) else { return nil }
            return (URL(filePath: (path as NSString).expandingTildeInPath), info)
        }.first ?? nil
    }

    // MARK: - Internals

    private static func chatID(guid: String, identifier: String, group: Bool) -> String {
        group ? guid : "dm:\(Address.normalize(identifier))"
    }

    private static func attachment(_ r: Row, at i: Int32 = 0) -> Attachment? {
        guard let guid = r.string(i) else { return nil }
        let name = r.string(i + 1) ?? "file"
        // Link previews are stored as attachments but aren't files anyone sent.
        if name.hasSuffix(".pluginPayloadAttachment") { return nil }
        return Attachment(guid: guid, name: name, mime: r.string(i + 2) ?? "application/octet-stream", size: r.int(i + 3), sticker: r.int(i + 4) != 0)
    }

    private func messages(_ tail: String, _ row: Int, _ limit: Int) throws -> [(row: Int, message: Message)] {
        func column(_ name: String) -> String { messageColumns.contains(name) ? "m.\(name)" : "NULL" }
        let sql = """
            SELECT m.ROWID, m.guid, m.text, m.attributedBody, h.id, m.is_from_me, m.date, m.date_delivered, m.date_read, m.is_read,
              m.service, m.error, m.item_type, m.group_title, m.associated_message_guid, m.associated_message_type,
              \(column("associated_message_emoji")), \(column("thread_originator_guid")), \(column("date_edited")), \(column("date_retracted")),
              m.balloon_bundle_id, m.subject, c.guid, c.chat_identifier, c.style, m.cache_has_attachments
            FROM message m
            JOIN chat c ON c.ROWID = (SELECT max(chat_id) FROM chat_message_join WHERE message_id = m.ROWID)
            LEFT JOIN handle h ON h.ROWID = m.handle_id
            WHERE \(tail)
            """
        var rows = try query(sql, bind: [.int(row), .int(limit)]) { r -> (row: Int, message: Message, files: Bool)? in
            guard let guid = r.string(1), let chatGuid = r.string(22) else { return nil }
            let edited = Self.milliseconds(r.int(18))
            let plain = r.string(2), rich = r.data(3).flatMap(AttributedBody.text)
            let text = (edited != nil ? rich ?? plain : plain ?? rich)?.replacingOccurrences(of: "\u{FFFC}", with: "")
            let message = Message(
                guid: guid,
                chatId: Self.chatID(guid: chatGuid, identifier: r.string(23) ?? chatGuid, group: r.int(24) == 43),
                sender: r.string(4).map(Address.normalize), fromMe: r.int(5) != 0,
                text: text?.isEmpty == true ? nil : text, subject: r.string(21),
                date: Self.milliseconds(r.int(6)) ?? 0, deliveredAt: Self.milliseconds(r.int(7)), readAt: Self.milliseconds(r.int(8)), isRead: r.int(9) != 0,
                editedAt: edited, retracted: r.int(19) != 0,
                service: r.string(10) ?? "iMessage", error: r.int(11), replyTo: r.string(17), itemType: r.int(12), groupTitle: r.string(13),
                balloon: r.string(20), attachments: [],
                reaction: Self.reaction(type: r.int(15), target: r.string(14), emoji: r.string(16)))
            return (r.int(0), message, r.int(25) != 0)
        }.compactMap { $0 }
        for i in rows.indices {
            if rows[i].files {
                rows[i].message.attachments = try query("""
                    SELECT a.guid, a.transfer_name, a.mime_type, a.total_bytes, a.is_sticker FROM attachment a
                    JOIN message_attachment_join j ON j.attachment_id = a.ROWID WHERE j.message_id = ?1 ORDER BY a.ROWID
                    """, bind: [.int(rows[i].row)]) { Self.attachment($0) }.compactMap { $0 }
            }
            // Unsending empties a message and counts as an edit.
            let m = rows[i].message
            if m.editedAt != nil, m.text == nil, m.attachments.isEmpty { rows[i].message.retracted = true }
        }
        return rows.map { ($0.row, $0.message) }
    }

    static func reaction(type: Int, target: String?, emoji: String?) -> Reaction? {
        guard (2000..<4000).contains(type), var target else { return nil }
        // Targets look like "p:0/GUID" or "bp:GUID".
        if let cut = target.lastIndex(where: { $0 == "/" || $0 == ":" }) { target = String(target[target.index(after: cut)...]) }
        let names = ["love", "like", "dislike", "laugh", "emphasize", "question"]
        let kind = type % 1000
        return Reaction(target: target, type: names.indices.contains(kind) ? names[kind] : "emoji", emoji: kind >= names.count ? emoji : nil, removed: type >= 3000)
    }

    /// Apple counts from 2001, in nanoseconds on current systems and in seconds for very old messages.
    static func milliseconds(_ value: Int) -> Int? {
        guard value > 0 else { return nil }
        return (value > 100_000_000_000 ? value / 1_000_000 : value * 1000) + 978_307_200_000
    }

    private static func columns(of table: String, in db: OpaquePointer?) throws -> Set<String> {
        Set(try run(db, "PRAGMA table_info(\(table))", []) { $0.string(1) ?? "" })
    }

    enum Value { case int(Int), text(String) }

    struct Row {
        let s: OpaquePointer?
        func int(_ i: Int32) -> Int { Int(sqlite3_column_int64(s, i)) }
        func string(_ i: Int32) -> String? {
            guard let c = sqlite3_column_text(s, i) else { return nil }
            return String(decoding: UnsafeBufferPointer(start: c, count: Int(sqlite3_column_bytes(s, i))), as: UTF8.self)
        }
        func data(_ i: Int32) -> Data? {
            guard let p = sqlite3_column_blob(s, i) else { return nil }
            return Data(bytes: p, count: Int(sqlite3_column_bytes(s, i)))
        }
    }

    private func query<T>(_ sql: String, bind: [Value] = [], _ map: (Row) -> T) throws -> [T] { try Self.run(db, sql, bind, map) }

    private static func run<T>(_ db: OpaquePointer?, _ sql: String, _ bind: [Value], _ map: (Row) -> T) throws -> [T] {
        var s: OpaquePointer?
        defer { sqlite3_finalize(s) }
        func fail(_ rc: Int32) -> DatabaseError { DatabaseError(code: rc, message: String(cString: sqlite3_errmsg(db))) }
        var rc = sqlite3_prepare_v2(db, sql, -1, &s, nil)
        guard rc == SQLITE_OK else { throw fail(rc) }
        for (i, v) in bind.enumerated() {
            switch v {
            case .int(let n): sqlite3_bind_int64(s, Int32(i + 1), Int64(n))
            case .text(let t): sqlite3_bind_text(s, Int32(i + 1), t, -1, unsafeBitCast(-1, to: sqlite3_destructor_type.self))
            }
        }
        var out: [T] = []
        while true {
            rc = sqlite3_step(s)
            if rc == SQLITE_DONE { return out }
            guard rc == SQLITE_ROW else { throw fail(rc) }
            out.append(map(Row(s: s)))
        }
    }
}
