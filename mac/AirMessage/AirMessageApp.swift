import SwiftUI

@main
struct AirMessageApp: App {
    @NSApplicationDelegateAdaptor(AppDelegate.self) private var delegate
    @State private var model = AppModel()

    var body: some Scene {
        Window("AirMessage", id: "main") {
            ContentView()
                .environment(model)
                .containerBackground(for: .window) { Sky() }
                .background(WindowReader { delegate.adopt($0) })
        }
        .windowStyle(.hiddenTitleBar)
        .windowResizability(.contentSize)
        .commands { CommandGroup(replacing: .newItem) {} }

        MenuBarExtra {
            MenuItems().environment(model)
        } label: {
            Image(systemName: menuSymbol).accessibilityLabel("AirMessage")
        }
    }

    private var menuSymbol: String {
        if case .online = model.status, model.linked { return model.needsAttention ? "exclamationmark.bubble" : "bubble.left.and.text.bubble.right.fill" }
        return "bubble.left.and.text.bubble.right"
    }
}

private struct MenuItems: View {
    @Environment(AppModel.self) private var model
    @Environment(\.openWindow) private var openWindow

    var body: some View {
        Text(model.linked ? StatusText(model.status).title : "Not connected")
        Divider()
        Button("Show AirMessage") {
            AppDelegate.showInDock()
            openWindow(id: "main")
            NSApp.activate()
        }
        Button("Open on the Web") { model.openWeb() }
        Divider()
        Button("Quit AirMessage") { NSApp.terminate(nil) }.keyboardShortcut("q")
    }
}

/// The same dusk sky as the website.
struct Sky: View {
    var body: some View {
        MeshGradient(width: 3, height: 3, points: [
            [0, 0], [0.5, 0], [1, 0],
            [0, 0.55], [0.45, 0.6], [1, 0.5],
            [0, 1], [0.5, 1], [1, 1],
        ], colors: [
            Color(hex: 0x0A1122), Color(hex: 0x0D1830), Color(hex: 0x0A1122),
            Color(hex: 0x1D3A7A), Color(hex: 0x24407F), Color(hex: 0x3B4384),
            Color(hex: 0x3A62C8), Color(hex: 0xB5698A), Color(hex: 0xFF9D6C),
        ])
        .ignoresSafeArea()
    }
}

extension Color {
    init(hex: UInt32) {
        self.init(red: Double(hex >> 16 & 0xFF) / 255, green: Double(hex >> 8 & 0xFF) / 255, blue: Double(hex & 0xFF) / 255)
    }
}
