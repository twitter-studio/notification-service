package func isDigit(_ byte: UInt8) -> Bool { (0x30...0x39).contains(byte) }

package func isLetterOrDigit(_ byte: UInt8) -> Bool {
  isDigit(byte) || (0x41...0x5A).contains(byte) || (0x61...0x7A).contains(byte)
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

  /// JavaScript's `length`.
  package var length: Int { utf16.count }
}
