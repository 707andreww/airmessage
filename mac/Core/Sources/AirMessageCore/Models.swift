import Foundation

public struct Chat: Codable, Hashable, Sendable {
    public var id: String
    /// What Messages calls this conversation. Used to send into it.
    public var guid: String
    public var identifier: String
    public var name: String?
    public var isGroup: Bool
    public var service: String
    public var participants: [String]
}

public struct Attachment: Codable, Hashable, Sendable {
    public var guid: String
    public var name: String
    public var mime: String
    public var size: Int
    public var sticker: Bool
}

public struct Reaction: Codable, Hashable, Sendable {
    public var target: String
    public var type: String
    public var emoji: String?
    public var removed: Bool
}

public struct Message: Codable, Hashable, Sendable {
    public var guid: String
    public var chatId: String
    public var sender: String?
    public var fromMe: Bool
    public var text: String?
    public var subject: String?
    public var date: Int
    public var deliveredAt: Int?
    public var readAt: Int?
    public var isRead: Bool
    public var editedAt: Int?
    public var retracted: Bool
    public var service: String
    public var error: Int
    public var replyTo: String?
    public var itemType: Int
    public var groupTitle: String?
    public var balloon: String?
    public var attachments: [Attachment]
    public var reaction: Reaction?
}

public struct Handle: Codable, Hashable, Sendable {
    public var id: String
    public var name: String?
    public var avatar: String?
    public var avatarVersion: String?
    public init(id: String, name: String?, avatar: String?, avatarVersion: String?) {
        self.id = id
        self.name = name
        self.avatar = avatar
        self.avatarVersion = avatarVersion
    }
}

public enum Address {
    /// Messages stores emails in whatever case they were typed.
    public static func normalize(_ s: String) -> String { s.contains("@") ? s.lowercased() : s }

    /// A key that matches a contact's "(555) 000-1111" to Messages' "+15550001111".
    public static func matchKey(_ s: String) -> String {
        if s.contains("@") { return s.lowercased() }
        return String(s.filter(\.isNumber).suffix(10))
    }
}
