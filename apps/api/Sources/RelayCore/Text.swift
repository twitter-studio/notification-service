package func isDigit(_ byte: UInt8) -> Bool { (0x30...0x39).contains(byte) }

package func isLetterOrDigit(_ byte: UInt8) -> Bool {
  isDigit(byte) || (0x41...0x5A).contains(byte) || (0x61...0x7A).contains(byte)
}

func isBase64URL(_ byte: UInt8) -> Bool {
  isLetterOrDigit(byte) || byte == UInt8(ascii: "_") || byte == UInt8(ascii: "-")
}

package func hexDigit(_ byte: UInt8) -> UInt8? {
  switch byte {
  case 0x30...0x39: byte - 0x30
  case 0x41...0x46: byte - 0x41 + 10
  case 0x61...0x66: byte - 0x61 + 10
  default: nil
  }
}

package func hex(_ bytes: some Sequence<UInt8>) -> String {
  let digits = Array("0123456789abcdef".utf8)
  return String(decoding: bytes.flatMap { [digits[Int($0 >> 4)], digits[Int($0 & 15)]] }, as: UTF8.self)
}

extension Array<UInt8> {
  var withoutByteOrderMark: ArraySlice<UInt8> { starts(with: [0xEF, 0xBB, 0xBF]) ? dropFirst(3) : self[...] }
}

extension StringProtocol {
  /// Every byte satisfies `allowed` and the length is within `count`.
  package func matches(_ count: ClosedRange<Int>, _ allowed: (UInt8) -> Bool) -> Bool {
    count.contains(utf8.count) && utf8.allSatisfy(allowed)
  }

  /// The rest after an exact byte prefix. `hasPrefix` compares canonical equivalents instead.
  package func after(_ prefix: String) -> String? {
    utf8.starts(with: prefix.utf8) ? String(decoding: utf8.dropFirst(prefix.utf8.count), as: UTF8.self) : nil
  }

  var isUUID: Bool {
    let bytes = Array(utf8)
    guard bytes.count == 36 else { return false }
    for (index, byte) in bytes.enumerated() {
      if [8, 13, 18, 23].contains(index) {
        guard byte == UInt8(ascii: "-") else { return false }
      } else if hexDigit(byte) == nil {
        return false
      }
    }
    if self == "00000000-0000-0000-0000-000000000000" || self == "ffffffff-ffff-ffff-ffff-ffffffffffff" { return true }
    return (0x31...0x38).contains(bytes[14]) && "89abAB".utf8.contains(bytes[19])
  }

  /// Code points, which is how zod counts the length of a string.
  var characterCount: Int { unicodeScalars.count }
}
