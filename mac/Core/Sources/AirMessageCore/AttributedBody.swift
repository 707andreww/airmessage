import Foundation

/// Messages keeps most text in an archived attributed string rather than the plain `text` column.
/// The archive is Apple's old "typedstream" format. The text is its first NSString: a `+` marker, a length, then UTF-8.
public enum AttributedBody {
    public static func text(from data: Data) -> String? {
        let bytes = [UInt8](data)
        guard let name = find(Array("NSString".utf8), in: bytes, from: 0),
              let plus = bytes[(name + 8)...].prefix(12).firstIndex(of: 0x2B) else { return nil }
        var i = plus + 1
        func little(_ count: Int) -> Int? {
            guard i + count <= bytes.count else { return nil }
            defer { i += count }
            return (0..<count).reduce(0) { $0 | Int(bytes[i + $1]) << (8 * $1) }
        }
        guard let first = little(1) else { return nil }
        let length: Int?
        switch first {
        case 0x81: length = little(2)
        case 0x82: length = little(4)
        case 0..<0x80: length = first
        default: length = nil
        }
        guard let length, i + length <= bytes.count else { return nil }
        return String(decoding: bytes[i..<(i + length)], as: UTF8.self)
    }

    private static func find(_ needle: [UInt8], in hay: [UInt8], from: Int) -> Int? {
        guard hay.count >= needle.count else { return nil }
        return (from...(hay.count - needle.count)).first { hay[$0..<($0 + needle.count)].elementsEqual(needle) }
    }
}
