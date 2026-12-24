import AppKit
import SwiftUI

/// Keeps the app in the Dock only while its window is open. The rest of the time it lives in the menu bar and keeps syncing.
@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate {
    private var openedAtLogin = false

    func applicationWillFinishLaunching(_ notification: Notification) {
        let event = NSAppleEventManager.shared().currentAppleEvent
        openedAtLogin = event?.eventID == kAEOpenApplication && event?.paramDescriptor(forKeyword: keyAEPropData)?.enumCodeValue == keyAELaunchedAsLogInItem
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }

    func adopt(_ window: NSWindow) {
        // Minimizing would leave an icon in the Dock, so that button and Command-M tuck the window away instead.
        let minimize = window.standardWindowButton(.miniaturizeButton)
        minimize?.target = self
        minimize?.action = #selector(hideWindow)
        let center = NotificationCenter.default
        center.removeObserver(self)
        center.addObserver(self, selector: #selector(windowShown), name: NSWindow.didBecomeKeyNotification, object: window)
        center.addObserver(self, selector: #selector(windowClosed), name: NSWindow.willCloseNotification, object: window)
        // Starting with the Mac shouldn't put a window in your face, unless there's still something to set up.
        if openedAtLogin, TokenStore.load() != nil { window.close() }
        openedAtLogin = false
    }

    static func showInDock() { NSApp.setActivationPolicy(.regular) }

    @objc private func hideWindow(_ sender: NSView) { sender.window?.close() }
    @objc private func windowShown() { Self.showInDock() }
    @objc private func windowClosed() { NSApp.setActivationPolicy(.accessory) }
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
