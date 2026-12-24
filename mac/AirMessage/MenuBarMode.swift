import AppKit
import SwiftUI

/// The app lives in the menu bar and never shows in the Dock (LSUIElement in Info.plist). Its window opens from the icon.
@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate, NSMenuDelegate {
    private var openedAtLogin = false
    private var window: NSWindow?
    private var item: NSStatusItem?
    private let model = AppModel.shared

    func applicationWillFinishLaunching(_ notification: Notification) {
        let event = NSAppleEventManager.shared().currentAppleEvent
        openedAtLogin = event?.eventID == kAEOpenApplication && event?.paramDescriptor(forKeyword: keyAEPropData)?.enumCodeValue == keyAELaunchedAsLogInItem
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        let name = "AirMessageIcon", key = "NSStatusItem Preferred Position \(name)"
        // New icons go to the far left, where a notch or a crowded menu bar hides them. Start further right.
        // Wherever you drag it after that is where it stays.
        if UserDefaults.standard.object(forKey: key) == nil { UserDefaults.standard.set(260.0, forKey: key) }
        let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
        item.autosaveName = name
        let menu = NSMenu()
        menu.delegate = self
        item.menu = menu
        self.item = item
        drawIcon()
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }

    /// Opening the app again, from Spotlight or Applications, brings its window back.
    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows: Bool) -> Bool {
        showWindow()
        return false
    }

    func adopt(_ window: NSWindow) {
        self.window = window
        window.isReleasedWhenClosed = false
        // Minimizing would leave a tile in the Dock, so that button and Command-M tuck the window away instead.
        let minimize = window.standardWindowButton(.miniaturizeButton)
        minimize?.target = self
        minimize?.action = #selector(hideWindow)
        // Starting with the Mac shouldn't put a window in your face, unless there's still something to set up.
        if openedAtLogin, model.linked { window.close() } else { NSApp.activate() }
        openedAtLogin = false
    }

    // MARK: - Menu bar icon

    private func drawIcon() {
        withObservationTracking {
            var symbol = "bubble.left.and.text.bubble.right"
            if case .online = model.status, model.linked { symbol = model.needsAttention ? "exclamationmark.bubble" : "bubble.left.and.text.bubble.right.fill" }
            item?.button?.image = NSImage(systemSymbolName: symbol, accessibilityDescription: "AirMessage")
        } onChange: { [weak self] in
            Task { @MainActor in self?.drawIcon() }
        }
    }

    func menuNeedsUpdate(_ menu: NSMenu) {
        menu.removeAllItems()
        menu.addItem(withTitle: model.linked ? StatusText(model.status).title : "Not connected", action: nil, keyEquivalent: "")
        menu.addItem(.separator())
        menu.addItem(withTitle: "Show AirMessage", action: #selector(showWindow), keyEquivalent: "").target = self
        menu.addItem(withTitle: "Open on the Web", action: #selector(openWeb), keyEquivalent: "").target = self
        menu.addItem(.separator())
        menu.addItem(withTitle: "Quit AirMessage", action: #selector(NSApplication.terminate), keyEquivalent: "q")
    }

    @objc private func showWindow() {
        window?.makeKeyAndOrderFront(nil)
        NSApp.activate()
    }
    @objc private func openWeb() { model.openWeb() }
    @objc private func hideWindow(_ sender: NSView) { sender.window?.close() }
}

/// Hands the window that SwiftUI made to the app delegate.
struct WindowReader: NSViewRepresentable {
    let found: @MainActor (NSWindow) -> Void

    final class Reader: NSView {
        var found: (@MainActor (NSWindow) -> Void)?
        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            guard window != nil else { return }
            // On the next turn, once SwiftUI has finished setting the window up.
            Task { @MainActor [weak self] in if let window = self?.window { self?.found?(window) } }
        }
    }

    func makeNSView(context: Context) -> Reader {
        let view = Reader()
        view.found = found
        return view
    }
    func updateNSView(_ view: Reader, context: Context) {}
}
