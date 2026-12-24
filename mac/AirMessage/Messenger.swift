import AirMessageCore
import AppKit

struct SendJob: Decodable, Sendable {
    let id: String
    let chatGuid: String?
    let recipient: String?
    let service: String?
    let text: String?
    let fileName: String?
}

/// Sends through the Messages app with AppleScript, the only route Apple leaves open.
enum Messenger {
    // Everything variable is passed as an argument, so message text can never become script.
    private static let script = """
        on run {kind, content, chatGuid, recipient, viaSMS}
          if kind is "file" then
            set payload to POSIX file content as alias
          else
            set payload to content
          end if
          with timeout of 60 seconds
            tell application "Messages"
              if chatGuid is not "" then
                send payload to chat id chatGuid
              else if viaSMS is "yes" then
                send payload to participant recipient of (first account whose service type is SMS)
              else
                send payload to participant recipient of (first account whose service type is iMessage)
              end if
            end tell
          end timeout
        end run
        """

    static let outbox = FileManager.default.homeDirectoryForCurrentUser.appending(path: "Pictures/AirMessage Outbox")

    static func send(_ job: SendJob, server: Server) async throws {
        var kind = "text", content = job.text ?? ""
        if let name = job.fileName {
            // Messages is sandboxed and only reads files from a few folders. Pictures is one of them.
            let folder = outbox.appending(path: UUID().uuidString)
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            var safe = name.replacing("/", with: "-").replacing(":", with: "-")
            while safe.hasPrefix(".") { safe.removeFirst() }
            let file = folder.appending(path: safe.isEmpty ? "file" : safe)
            try await server.download(outgoing: job.id, to: file)
            kind = "file"
            content = file.path
        }
        try await osascript([kind, content, job.chatGuid ?? "", job.recipient ?? "", job.service == "SMS" ? "yes" : "no"])
    }

    /// Messages copies files as it sends them, so ours can go after a day.
    static func cleanOutbox() {
        let old = Date.now.addingTimeInterval(-86_400)
        for f in (try? FileManager.default.contentsOfDirectory(at: outbox, includingPropertiesForKeys: [.creationDateKey])) ?? []
        where ((try? f.resourceValues(forKeys: [.creationDateKey]))?.creationDate ?? .now) < old {
            try? FileManager.default.removeItem(at: f)
        }
    }

    private static func osascript(_ arguments: [String]) async throws {
        let process = Process(), errors = Pipe()
        process.executableURL = URL(filePath: "/usr/bin/osascript")
        process.arguments = ["-e", script, "--"] + arguments
        process.standardOutput = FileHandle.nullDevice
        process.standardError = errors
        let status: Int32 = try await withCheckedThrowingContinuation { done in
            process.terminationHandler = { done.resume(returning: $0.terminationStatus) }
            do { try process.run() } catch {
                process.terminationHandler = nil
                done.resume(throwing: error)
            }
        }
        guard status != 0 else { return }
        let output = String(decoding: errors.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self)
        throw ServerError.rejected(0, output.contains("-1743") ? "AirMessage isn't allowed to control Messages on your Mac" : clean(output))
    }

    private static func clean(_ s: String) -> String {
        let line = s.split(separator: "\n").last.map(String.init) ?? "Messages refused it"
        return line.replacing(#/^.*execution error: /#, with: "").replacing(#/ \(-?\d+\)$/#, with: "")
    }
}
