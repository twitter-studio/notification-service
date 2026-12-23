package enum Base64URL {
  private static let alphabet = Array("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_".utf8)

  /// Without `=` padding.
  package static func encode(_ bytes: [UInt8]) -> String {
    var out: [UInt8] = []
    out.reserveCapacity((bytes.count * 4 + 2) / 3)
    var bits: UInt32 = 0
    var count = 0
    for byte in bytes {
      bits = bits << 8 | UInt32(byte)
      count += 8
      while count >= 6 {
        count -= 6
        out.append(alphabet[Int(bits >> UInt32(count) & 63)])
      }
    }
    if count > 0 { out.append(alphabet[Int(bits << UInt32(6 - count) & 63)]) }
    return String(decoding: out, as: UTF8.self)
  }

  /// Nil unless the text is what `encode` returns for some bytes. Public keys are compared as text, so
  /// each byte sequence must have one encoding.
  package static func decode(_ text: String) -> [UInt8]? {
    var bits: UInt32 = 0
    var count = 0
    var out: [UInt8] = []
    for byte in text.utf8 {
      let value: UInt8
      switch byte {
      case 0x41...0x5A: value = byte - 0x41
      case 0x61...0x7A: value = byte - 0x61 + 26
      case 0x30...0x39: value = byte - 0x30 + 52
      case UInt8(ascii: "-"): value = 62
      case UInt8(ascii: "_"): value = 63
      default: return nil
      }
      bits = (bits << 6 | UInt32(value)) & 0xFFFF
      count += 6
      if count >= 8 {
        count -= 8
        out.append(UInt8(truncatingIfNeeded: bits >> UInt32(count)))
      }
    }
    // The rest must be shorter than a character and hold no bits.
    guard count < 6, bits & (1 << UInt32(count) - 1) == 0 else { return nil }
    return out
  }
}

/// A Base64-encoded 32-byte secret key. Nil on invalid input.
func decodeKey32(_ encoded: String) -> [UInt8]? {
  guard let bytes = decodeBase64(Array(encoded.utf8)), bytes.count == 32 else { return nil }
  return bytes
}

/// Like `atob` without spaces: the padding is optional, and unused bits are ignored.
func decodeBase64(_ encoded: [UInt8]) -> [UInt8]? {
  var text = encoded[...]
  if text.count.isMultiple(of: 4) {
    for _ in 0..<2 where text.last == UInt8(ascii: "=") { text.removeLast() }
  }
  guard text.count % 4 != 1 else { return nil }
  var bits: UInt32 = 0
  var count = 0
  var out: [UInt8] = []
  out.reserveCapacity(text.count * 3 / 4)
  for byte in text {
    let value: UInt8
    switch byte {
    case 0x41...0x5A: value = byte - 0x41
    case 0x61...0x7A: value = byte - 0x61 + 26
    case 0x30...0x39: value = byte - 0x30 + 52
    case UInt8(ascii: "+"): value = 62
    case UInt8(ascii: "/"): value = 63
    default: return nil
    }
    bits = (bits << 6 | UInt32(value)) & 0xFFFF
    count += 6
    if count >= 8 {
      count -= 8
      out.append(UInt8(truncatingIfNeeded: bits >> UInt32(count)))
    }
  }
  return out
}
