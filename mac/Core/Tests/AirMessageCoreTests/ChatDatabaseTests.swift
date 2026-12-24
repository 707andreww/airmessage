import Foundation
import SQLite3
import Testing
@testable import AirMessageCore

/// Builds a throwaway database shaped like Messages' own. Never touches the real one.
private func sample(extra: String = "", modern: Bool = true) throws -> ChatDatabase {
    let url = FileManager.default.temporaryDirectory.appending(path: "am-\(UUID().uuidString).db")
    var db: OpaquePointer?
    #expect(sqlite3_open(url.path, &db) == SQLITE_OK)
    defer { sqlite3_close(db) }
    let sql = """
        CREATE TABLE message (ROWID INTEGER PRIMARY KEY, guid TEXT, text TEXT, attributedBody BLOB, handle_id INTEGER DEFAULT 0, is_from_me INTEGER DEFAULT 0,
          date INTEGER, date_delivered INTEGER DEFAULT 0, date_read INTEGER DEFAULT 0, is_read INTEGER DEFAULT 0, service TEXT DEFAULT 'iMessage', error INTEGER DEFAULT 0,
          item_type INTEGER DEFAULT 0, group_title TEXT, associated_message_guid TEXT, associated_message_type INTEGER DEFAULT 0, balloon_bundle_id TEXT, subject TEXT,
          cache_has_attachments INTEGER DEFAULT 0\(modern ? ", associated_message_emoji TEXT, thread_originator_guid TEXT, date_edited INTEGER DEFAULT 0, date_retracted INTEGER DEFAULT 0" : ""));
        CREATE TABLE chat (ROWID INTEGER PRIMARY KEY, guid TEXT, chat_identifier TEXT, display_name TEXT, style INTEGER, service_name TEXT);
        CREATE TABLE handle (ROWID INTEGER PRIMARY KEY, id TEXT, service TEXT);
        CREATE TABLE chat_message_join (chat_id INTEGER, message_id INTEGER, message_date INTEGER);
        CREATE TABLE chat_handle_join (chat_id INTEGER, handle_id INTEGER);
        CREATE TABLE attachment (ROWID INTEGER PRIMARY KEY, guid TEXT, filename TEXT, mime_type TEXT, transfer_name TEXT, total_bytes INTEGER, is_sticker INTEGER DEFAULT 0);
        CREATE TABLE message_attachment_join (message_id INTEGER, attachment_id INTEGER);
        INSERT INTO handle VALUES (1,'+15550001111','iMessage'),(2,'+15550001111','SMS'),(3,'Pal@Example.com','iMessage');
        INSERT INTO chat VALUES (1,'SMS;-;+15550001111','+15550001111','',45,'SMS'),(2,'iMessage;-;+15550001111','+15550001111','',45,'iMessage'),(3,'iMessage;+;chat9','chat9','Trip',43,'iMessage');
        INSERT INTO chat_handle_join VALUES (1,2),(2,1),(3,1),(3,3);
        INSERT INTO message (ROWID,guid,text,handle_id,date) VALUES (1,'A','hello',1,700000000000000000),(2,'B','old text',2,500000000);
        INSERT INTO chat_message_join VALUES (2,1,700000000000000000),(1,2,500000000);
        \(extra)
        """
    var error: UnsafeMutablePointer<CChar>?
    sqlite3_exec(db, sql, nil, nil, &error)
    if let error { Issue.record("\(String(cString: error))") }
    return try ChatDatabase(url: url)
}

@Test func mergesOnePersonsThreadsAndKeepsTheNewestSendTarget() throws {
    let chats = try sample().chats()
    #expect(chats.map(\.id) == ["dm:+15550001111", "iMessage;+;chat9"])
    #expect(chats[0].guid == "iMessage;-;+15550001111")
    #expect(chats[1].participants == ["+15550001111", "pal@example.com"])
}

@Test func convertsBothDateFormats() throws {
    let rows = try sample().messages(after: 0, limit: 10)
    #expect(rows.map(\.message.date) == [1_678_307_200_000, 1_478_307_200_000])
    #expect(Set(rows.map(\.message.chatId)) == ["dm:+15550001111"])
}

@Test func pagesBothWays() throws {
    let db = try sample()
    #expect(try db.messages(after: 1, limit: 10).map(\.row) == [2])
    #expect(try db.messages(before: 3, limit: 1).map(\.row) == [2])
    #expect(try db.newestRow() == 2)
}

@Test func readsWholeConversationsNewestFirst() throws {
    let db = try sample(extra: """
        INSERT INTO message (ROWID,guid,text,date,is_from_me) VALUES (3,'C','third',710000000000000000,1),(4,'G','in the group',720000000000000000,0);
        INSERT INTO message (ROWID,guid,date,associated_message_guid,associated_message_type) VALUES (5,'R',730000000000000000,'p:0/C',2000),(6,'R2',740000000000000000,'p:0/B',2000);
        INSERT INTO chat_message_join VALUES (2,3,710000000000000000),(3,4,720000000000000000),(2,5,730000000000000000),(2,6,740000000000000000);
        """)
    let all = try db.conversations()
    #expect(all.map(\.id) == ["dm:+15550001111", "iMessage;+;chat9"])
    let rows = all[0].rows
    #expect(Set(rows) == [1, 2])
    #expect(try db.messages(in: rows, skipping: 0, limit: 3).map(\.guid) == ["R2", "R", "C"])
    #expect(try db.messages(in: rows, skipping: 3, limit: 3).map(\.guid) == ["A", "B"])
    #expect(try db.latest(in: rows, count: 2).map(\.guid) == ["C", "A", "R"])
    #expect(try db.chats().map(\.replied) == [true, false])
}

@Test func searchesPlainAndArchivedText() throws {
    let db = try sample()
    #expect(try db.search("HELLO", limit: 10).map(\.guid) == ["A"])
    #expect(try db.search("l", limit: 1).map(\.guid) == ["B"])
    #expect(try db.search("100%", limit: 5).isEmpty)
}

@Test func readsReactionsRepliesEditsAndUnsends() throws {
    let rows = try sample(extra: """
        INSERT INTO message (ROWID,guid,date,associated_message_guid,associated_message_type,associated_message_emoji) VALUES
          (3,'R1',1,'p:0/A',2000,NULL),(4,'R2',1,'bp:A',3003,NULL),(5,'R3',1,'p:1/A',2006,'🔥');
        INSERT INTO message (ROWID,guid,text,date,thread_originator_guid) VALUES (6,'C','re',1,'A');
        INSERT INTO message (ROWID,guid,date,date_edited) VALUES (7,'D',1,5);
        INSERT INTO chat_message_join VALUES (2,3,1),(2,4,1),(2,5,1),(2,6,1),(2,7,1);
        """).messages(after: 2, limit: 10).map(\.message)
    #expect(rows[0].reaction == Reaction(target: "A", type: "love", emoji: nil, removed: false))
    #expect(rows[1].reaction == Reaction(target: "A", type: "laugh", emoji: nil, removed: true))
    #expect(rows[2].reaction == Reaction(target: "A", type: "emoji", emoji: "🔥", removed: false))
    #expect(rows[3].replyTo == "A")
    #expect(rows[4].retracted)
}

@Test func listsRealAttachmentsOnly() throws {
    let db = try sample(extra: """
        INSERT INTO message (ROWID,guid,text,date,cache_has_attachments) VALUES (3,'P','\u{FFFC}',1,1);
        INSERT INTO chat_message_join VALUES (3,3,1);
        INSERT INTO attachment VALUES (1,'att1','~/Library/Messages/Attachments/x.heic','image/heic','x.heic',42,0),(2,'att2','~/y','x','z.pluginPayloadAttachment',1,0);
        INSERT INTO message_attachment_join VALUES (3,1),(3,2);
        """)
    let m = try #require(try db.messages(after: 2, limit: 1).first?.message)
    #expect(m.text == nil)
    #expect(m.attachments.map(\.guid) == ["att1"])
    #expect(try db.attachment(guid: "att1")?.url.path.hasPrefix("/Users") == true)
    #expect(try db.attachment(guid: "../../etc/passwd") == nil)
}

@Test func worksWithoutNewerColumns() throws {
    #expect(try sample(modern: false).messages(after: 0, limit: 5).count == 2)
}

@Test(arguments: ["hi", "naïve 😂 café", String(repeating: "long ", count: 60), String(repeating: "x", count: 70_000)])
func decodesArchivedText(_ text: String) throws {
    // Archived with the same Foundation class Messages uses.
    let archiver = NSClassFromString("NSArchiver") as! NSObject.Type
    let data = archiver.perform(NSSelectorFromString("archivedDataWithRootObject:"), with: NSAttributedString(string: text)).takeUnretainedValue() as! Data
    #expect(AttributedBody.text(from: data) == text)
}

@Test func survivesDamagedArchives() {
    for bytes in [[], Array("NSString".utf8), Array("NSString".utf8) + [1, 0x2B], Array("NSString".utf8) + [0x2B, 0x82, 255, 255, 255, 127]] as [[UInt8]] {
        #expect(AttributedBody.text(from: Data(bytes)) == nil)
    }
}

@Test func matchesContactsToHandles() {
    #expect(["(555) 000-1111", "1 555 000 1111", "+44 20 7946 0000", "Pal@Example.com", "72345"].map(Address.international) == ["+15550001111", "+15550001111", "+442079460000", "pal@example.com", "72345"])
    #expect(Address.matchKey("(555) 000-1111") == Address.matchKey("+15550001111"))
    #expect(Address.matchKey("Pal@Example.com") == "pal@example.com")
}
