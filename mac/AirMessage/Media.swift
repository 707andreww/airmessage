import AVFoundation
import ImageIO
import UniformTypeIdentifiers

/// Converts Apple-only formats into ones any headset browser can show.
enum Media {
    struct Output { let url: URL; let name: String; let mime: String; let temporary: Bool }

    static func prepare(_ url: URL, name: String, mime: String) async -> Output {
        let original = Output(url: url, name: name, mime: mime, temporary: false)
        let ext = url.pathExtension.lowercased()
        let stem = (name as NSString).deletingPathExtension
        let out = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        if ["heic", "heics", "heif", "tiff", "tif"].contains(ext) || ["image/heic", "image/heif", "image/tiff"].contains(mime) {
            return jpeg(url, to: out) ? Output(url: out, name: stem + ".jpg", mime: "image/jpeg", temporary: true) : original
        }
        if ext == "mov" || mime == "video/quicktime" {
            return await export(url, AVAssetExportPreset1280x720, .mp4, to: out) ? Output(url: out, name: stem + ".mp4", mime: "video/mp4", temporary: true) : original
        }
        if ["caf", "amr"].contains(ext) || mime == "audio/x-caf" {
            return await export(url, AVAssetExportPresetAppleM4A, .m4a, to: out) ? Output(url: out, name: stem + ".m4a", mime: "audio/mp4", temporary: true) : original
        }
        return original
    }

    /// Shrinks a contact photo to what a small circle needs. A few kilobytes instead of a few dozen.
    static func avatar(_ data: Data) -> Data? {
        let options: [CFString: Any] = [kCGImageSourceCreateThumbnailFromImageAlways: true, kCGImageSourceCreateThumbnailWithTransform: true, kCGImageSourceThumbnailMaxPixelSize: 144]
        let out = NSMutableData()
        guard let source = CGImageSourceCreateWithData(data as CFData, nil),
              let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary),
              let dest = CGImageDestinationCreateWithData(out, UTType.jpeg.identifier as CFString, 1, nil) else { return nil }
        CGImageDestinationAddImage(dest, image, [kCGImageDestinationLossyCompressionQuality: 0.75] as CFDictionary)
        return CGImageDestinationFinalize(dest) ? out as Data : nil
    }

    private static func jpeg(_ url: URL, to out: URL) -> Bool {
        let options: [CFString: Any] = [kCGImageSourceCreateThumbnailFromImageAlways: true, kCGImageSourceCreateThumbnailWithTransform: true, kCGImageSourceThumbnailMaxPixelSize: 2560]
        guard let source = CGImageSourceCreateWithURL(url as CFURL, nil),
              let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary),
              let dest = CGImageDestinationCreateWithURL(out as CFURL, UTType.jpeg.identifier as CFString, 1, nil) else { return false }
        CGImageDestinationAddImage(dest, image, [kCGImageDestinationLossyCompressionQuality: 0.85] as CFDictionary)
        return CGImageDestinationFinalize(dest)
    }

    private static func export(_ url: URL, _ preset: String, _ type: AVFileType, to out: URL) async -> Bool {
        guard let session = AVAssetExportSession(asset: AVURLAsset(url: url), presetName: preset) else { return false }
        do {
            try await session.export(to: out, as: type)
            return true
        } catch {
            try? FileManager.default.removeItem(at: out)
            return false
        }
    }
}
