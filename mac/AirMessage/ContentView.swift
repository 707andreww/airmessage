import SwiftUI

struct StatusText {
    let title: String
    let detail: String
    let symbol: String
    let tint: Color

    init(_ status: SyncStatus) {
        switch status {
        case .connecting:
            (title, detail, symbol, tint) = ("Connecting", "Reaching your server.", "antenna.radiowaves.left.and.right", .blue)
        case .needsAccess:
            (title, detail, symbol, tint) = ("Waiting for access", "Turn on Full Disk Access below so AirMessage can read your messages.", "lock.fill", .orange)
        case .online(let progress) where progress < 1:
            (title, detail, symbol, tint) = ("Connected", "Copying your contacts and latest messages.", "checkmark", .green)
        case .online:
            (title, detail, symbol, tint) = ("Connected", "Everything is up to date.", "checkmark", .green)
        case .offline(let reason):
            (title, detail, symbol, tint) = ("Can't reach your server", "\(reason) Trying again shortly.", "wifi.slash", .orange)
        case .unauthorized:
            (title, detail, symbol, tint) = ("Not authorized", "Connect this Mac again.", "lock.fill", .orange)
        }
    }
}

struct ContentView: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        GlassEffectContainer(spacing: 14) {
            VStack(spacing: 14) {
                if model.linked { Linked() } else { Welcome() }
                if let error = model.error {
                    Label(error, systemImage: "exclamationmark.triangle.fill")
                        .font(.callout)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(14)
                        .glassEffect(.regular.tint(.orange.opacity(0.35)), in: .rect(cornerRadius: 20))
                }
            }
        }
        .padding(20)
        .frame(width: 440)
        .fixedSize(horizontal: false, vertical: true)
        .preferredColorScheme(.dark)
        .animation(.smooth, value: model.linked)
        .animation(.smooth, value: model.error)
    }
}

private struct Welcome: View {
    @Environment(AppModel.self) private var model
    @State private var editing = false

    var body: some View {
        @Bindable var model = model
        VStack(spacing: 16) {
            Image(nsImage: NSApp.applicationIconImage)
                .resizable()
                .frame(width: 112, height: 112)
                .accessibilityHidden(true)
            Text("AirMessage").font(.system(size: 32, weight: .bold, design: .rounded))
            Text("Connect this Mac to read and send your iMessages from any browser, headset included.")
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
            Button {
                Task { await model.link() }
            } label: {
                Text(model.linking ? "Waiting for your browser…" : "Connect")
                    .font(.title3.weight(.semibold))
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 6)
            }
            .buttonStyle(.glassProminent)
            .controlSize(.extraLarge)
            .disabled(model.linking)
            .keyboardShortcut(.defaultAction)
            if editing {
                TextField("Server address", text: $model.serverAddress)
                    .textFieldStyle(.roundedBorder)
                    .onSubmit { editing = false }
            } else {
                Button(model.serverURL?.host() ?? model.serverAddress) { editing = true }
                    .buttonStyle(.plain)
                    .foregroundStyle(.secondary)
                    .help("Change the server address")
            }
        }
        .padding(28)
        .frame(maxWidth: .infinity)
        .glassEffect(.regular, in: .rect(cornerRadius: 32))
    }
}

private struct Linked: View {
    @Environment(AppModel.self) private var model
    @State private var confirming = false
    @State private var confirmingClear = false

    var body: some View {
        @Bindable var model = model
        let text = StatusText(model.status)

        VStack(spacing: 14) {
            Image(systemName: text.symbol)
                .font(.system(size: 34, weight: .semibold))
                .contentTransition(.symbolEffect(.replace))
                .frame(width: 88, height: 88)
                .glassEffect(.regular.tint(text.tint.opacity(0.55)), in: .circle)
                .accessibilityHidden(true)
            VStack(spacing: 4) {
                Text(text.title).font(.system(size: 26, weight: .bold, design: .rounded))
                Text(text.detail).foregroundStyle(.secondary).multilineTextAlignment(.center)
            }
            if case .online(let progress) = model.status, progress < 1 {
                ProgressView(value: progress) { EmptyView() } currentValueLabel: { Text(progress, format: .percent.precision(.fractionLength(0))) }
            }
            Button("Open on the Web", systemImage: "safari") { model.openWeb() }
                .buttonStyle(.glassProminent)
                .controlSize(.large)
        }
        .padding(24)
        .frame(maxWidth: .infinity)
        .glassEffect(.regular, in: .rect(cornerRadius: 32))

        VStack(spacing: 14) {
            ForEach(Permission.allCases) { PermissionRow(permission: $0) }
        }
        .padding(18)
        .glassEffect(.regular, in: .rect(cornerRadius: 26))

        VStack(spacing: 12) {
            Toggle(isOn: $model.openAtLogin) { row("Open at login", "Keeps syncing after a restart") }
            Toggle(isOn: $model.keepAwake) { row("Keep this Mac awake", "A sleeping Mac can't sync. The screen can still turn off") }
        }
        .toggleStyle(.switch)
        .padding(18)
        .glassEffect(.regular, in: .rect(cornerRadius: 26))

        HStack(spacing: 12) {
            row("Website database", "Contacts, your last few messages, and chats you've opened")
            Button(model.clearing ? "Clearing…" : "Clear") { confirmingClear = true }
                .buttonStyle(.glass)
                .disabled(model.clearing)
                .confirmationDialog("Clear the website's database?", isPresented: $confirmingClear) {
                    Button("Clear Database", role: .destructive) { Task { await model.clearDatabase() } }
                } message: {
                    Text("Nothing on your Mac or iPhone is deleted. AirMessage then copies your contacts and latest messages again. To leave it empty, disconnect this Mac afterwards.")
                }
        }
        .padding(18)
        .glassEffect(.regular, in: .rect(cornerRadius: 26))

        Button("Disconnect This Mac") { confirming = true }
            .buttonStyle(.plain)
            .foregroundStyle(.secondary)
            .confirmationDialog("Disconnect this Mac?", isPresented: $confirming) {
                Button("Disconnect", role: .destructive) { model.unlink() }
            } message: {
                Text("The website keeps the messages it already has, but stops getting new ones.")
            }
    }

    private func row(_ title: String, _ detail: String) -> some View {
        VStack(alignment: .leading, spacing: 1) {
            Text(title).fontWeight(.medium)
            Text(detail).font(.callout).foregroundStyle(.secondary)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

private struct PermissionRow: View {
    @Environment(AppModel.self) private var model
    let permission: Permission

    var body: some View {
        HStack(spacing: 12) {
            Image(systemName: permission.symbol).font(.title2).frame(width: 30).accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 1) {
                Text(permission.title).fontWeight(.medium)
                Text(permission.reason).font(.callout).foregroundStyle(.secondary)
            }
            Spacer(minLength: 8)
            if model.granted[permission] == true {
                Image(systemName: "checkmark.circle.fill").font(.title2).foregroundStyle(.green).accessibilityLabel("Allowed")
            } else {
                Button("Allow") { Task { await model.request(permission) } }.buttonStyle(.glass)
            }
        }
    }
}
