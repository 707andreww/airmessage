import AirMessageCore
import AppKit
import Contacts
import CryptoKit

enum Permission: CaseIterable, Identifiable {
    case messages, automation, contacts
    var id: Self { self }

    var title: String {
        switch self {
        case .messages: "Full Disk Access"
        case .automation: "Control Messages"
        case .contacts: "Contacts"
        }
    }
    var reason: String {
        switch self {
        case .messages: "Lets AirMessage read your conversations"
        case .automation: "Lets AirMessage send what you write on the web"
        case .contacts: "Shows names and photos instead of numbers"
        }
    }
    var symbol: String {
        switch self {
        case .messages: "internaldrive"
        case .automation: "paperplane"
        case .contacts: "person.crop.circle"
        }
    }

    func granted() async -> Bool {
        switch self {
        case .messages: (try? ChatDatabase()) != nil
        case .automation: await Self.automation(ask: false) == noErr
        case .contacts: CNContactStore.authorizationStatus(for: .contacts) == .authorized
        }
    }

    /// Shows the system prompt when macOS allows one, otherwise opens the right page in System Settings.
    @MainActor
    func request() async {
        switch self {
        case .messages:
            open("Privacy_AllFiles")
        case .automation:
            let config = NSWorkspace.OpenConfiguration()
            config.activates = false
            _ = try? await NSWorkspace.shared.openApplication(at: URL(filePath: "/System/Applications/Messages.app"), configuration: config)
            if await Self.automation(ask: true) != noErr { open("Privacy_Automation") }
        case .contacts:
            if (try? await CNContactStore().requestAccess(for: .contacts)) != true { open("Privacy_Contacts") }
        }
    }

    @MainActor
    private func open(_ page: String) {
        NSWorkspace.shared.open(URL(string: "x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension?\(page)")!)
    }

    /// Blocks while the system prompt is up, so it runs off the main thread. Answers "not running" if Messages is closed.
    private static func automation(ask: Bool) async -> OSStatus {
        await withCheckedContinuation { done in
            DispatchQueue.global().async {
                let target = NSAppleEventDescriptor(bundleIdentifier: "com.apple.MobileSMS")
                done.resume(returning: AEDeterminePermissionToAutomateTarget(target.aeDesc, typeWildCard, typeWildCard, ask))
            }
        }
    }
}

enum AddressBook {
    struct Person { let id: String; let name: String?; let photo: Data?; let photoVersion: String? }

    /// Everyone in your messages, plus the numbers and emails of everyone in Contacts.
    static func people(for ids: [String]) -> [Person] {
        var known: [String: (name: String, photo: Data?, version: String?)] = [:]
        var extra: [String: String] = [:]
        if CNContactStore.authorizationStatus(for: .contacts) == .authorized {
            let keys = [CNContactFormatter.descriptorForRequiredKeys(for: .fullName), CNContactPhoneNumbersKey as CNKeyDescriptor,
                        CNContactEmailAddressesKey as CNKeyDescriptor, CNContactThumbnailImageDataKey as CNKeyDescriptor, CNContactOrganizationNameKey as CNKeyDescriptor]
            try? CNContactStore().enumerateContacts(with: CNContactFetchRequest(keysToFetch: keys)) { c, _ in
                let name = CNContactFormatter.string(from: c, style: .fullName) ?? c.organizationName
                guard !name.isEmpty else { return }
                let version = c.thumbnailImageData.map { SHA256.hash(data: $0).prefix(6).map { String(format: "%02x", $0) }.joined() }
                for address in c.phoneNumbers.map(\.value.stringValue) + c.emailAddresses.map({ $0.value as String }) {
                    let key = Address.matchKey(address)
                    guard !key.isEmpty else { continue }
                    known[key] = (name, c.thumbnailImageData, version)
                    extra[key] = Address.international(address)
                }
            }
        }
        for id in ids { extra[Address.matchKey(id)] = nil }
        return (ids + extra.values.sorted()).map { id in
            let person = known[Address.matchKey(id)]
            return Person(id: id, name: person?.name, photo: person?.photo, photoVersion: person?.version)
        }
    }
}
