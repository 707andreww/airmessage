import AppKit
import AuthenticationServices
import Observation
import ServiceManagement

@MainActor @Observable
final class AppModel {
    static let shared = AppModel()
    static let defaultServer = "https://am.707andreww.site"

    private(set) var linked: Bool
    private(set) var status: SyncStatus = .connecting
    private(set) var granted: [Permission: Bool] = [:]
    private(set) var linking = false
    private(set) var clearing = false
    var error: String?

    var serverAddress: String { didSet { UserDefaults.standard.set(serverAddress, forKey: "server") } }
    var keepAwake: Bool { didSet { UserDefaults.standard.set(keepAwake, forKey: "keepAwake"); updateActivity() } }
    var openAtLogin: Bool {
        didSet {
            guard openAtLogin != oldValue, openAtLogin != (SMAppService.mainApp.status == .enabled) else { return }
            do { try openAtLogin ? SMAppService.mainApp.register() : SMAppService.mainApp.unregister() } catch {
                self.error = "macOS wouldn't change that: \(error.localizedDescription)"
                openAtLogin = SMAppService.mainApp.status == .enabled
            }
        }
    }

    private var engine: Task<Void, Never>?
    private var activity: NSObjectProtocol?
    private let linker = Linker()
    private var token: String?

    private init() {
        let d = UserDefaults.standard
        serverAddress = d.string(forKey: "server") ?? Self.defaultServer
        keepAwake = d.bool(forKey: "keepAwake")
        openAtLogin = SMAppService.mainApp.status == .enabled
        var saved = TokenStore.load()
        #if DEBUG
        // Lets the integration test start with a link already in place.
        let environment = ProcessInfo.processInfo.environment
        if let test = environment["AIRMESSAGE_TOKEN"], let server = environment["AIRMESSAGE_SERVER"] {
            saved = test
            serverAddress = server
        }
        #endif
        token = saved
        linked = saved != nil
        updateActivity()
        Messenger.cleanOutbox()
        startEngine()
        Task { [weak self] in
            while let self {
                await self.checkPermissions()
                try? await Task.sleep(for: .seconds(3))
            }
        }
    }

    var serverURL: URL? {
        var s = serverAddress.trimmingCharacters(in: .whitespacesAndNewlines)
        if !s.contains("://") { s = "https://" + s }
        while s.hasSuffix("/") { s.removeLast() }
        guard let url = URL(string: s), let host = url.host() else { return nil }
        // Messages must never cross the internet unencrypted.
        return url.scheme == "https" || (url.scheme == "http" && ["localhost", "127.0.0.1"].contains(host)) ? url : nil
    }

    var needsAttention: Bool { linked && Permission.allCases.contains { granted[$0] == false } }

    func link() async {
        guard let url = serverURL else { return error = "Enter your server's https address." }
        linking = true
        error = nil
        defer { linking = false }
        do {
            let new = try await linker.link(to: url)
            try TokenStore.save(new)
            SyncEngine.forgetProgress()
            token = new
            linked = true
            startEngine()
        } catch let e as ASWebAuthenticationSessionError where e.code == .canceledLogin {
        } catch {
            self.error = error.localizedDescription
        }
    }

    func unlink() {
        engine?.cancel()
        try? TokenStore.save(nil)
        SyncEngine.forgetProgress()
        token = nil
        linked = false
    }

    /// Empties the server's copy, then starts it over with contacts and the latest messages.
    func clearDatabase() async {
        guard let token, let url = serverURL, !clearing else { return }
        clearing = true
        error = nil
        let running = engine
        running?.cancel()
        await running?.value
        do {
            try await Server(base: url, token: token).post("/api/mac/clear", [String: String]())
            SyncEngine.forgetProgress()
        } catch {
            self.error = "Couldn't clear the database: \(error.localizedDescription)"
        }
        clearing = false
        startEngine()
    }

    func openWeb() { if let url = serverURL { NSWorkspace.shared.open(url) } }

    func request(_ p: Permission) async {
        await p.request()
        await checkPermissions()
    }

    private func checkPermissions() async {
        for p in Permission.allCases {
            let now = await p.granted()
            if granted[p] != now { granted[p] = now }
        }
    }

    private func startEngine() {
        engine?.cancel()
        guard let token, let url = serverURL else { return }
        status = .connecting
        let sync = SyncEngine(server: Server(base: url, token: token)) { [weak self] status in
            Task { @MainActor in self?.received(status) }
        }
        engine = Task.detached { await sync.run() }
    }

    private func received(_ new: SyncStatus) {
        guard linked else { return }
        if new == .unauthorized {
            unlink()
            error = "This Mac was unlinked from the website. Connect it again to keep syncing."
        } else if status != new {
            status = new
        }
    }

    /// Without this, macOS slows down apps whose windows are hidden, and messages would arrive late.
    private func updateActivity() {
        if let activity { ProcessInfo.processInfo.endActivity(activity) }
        activity = ProcessInfo.processInfo.beginActivity(
            options: keepAwake ? [.userInitiated] : [.userInitiatedAllowingIdleSystemSleep], reason: "Syncing messages")
    }
}
