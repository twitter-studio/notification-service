/// Milliseconds since 1970 for `2026-01-31T23:59:59.123Z`. Nil for other forms, including offsets and
/// days that do not exist. Digits after the milliseconds are dropped.
func parseDateTime(_ text: String) -> Int64? {
  let bytes = Array(text.utf8)
  guard bytes.count >= 20, bytes.last == UInt8(ascii: "Z") else { return nil }
  func number(_ range: Range<Int>) -> Int64? {
    guard bytes[range].allSatisfy(isDigit) else { return nil }
    return bytes[range].reduce(0) { $0 * 10 + Int64($1 - 0x30) }
  }
  for (index, separator) in [(4, "-"), (7, "-"), (10, "T"), (13, ":"), (16, ":")] {
    guard bytes[index] == separator.utf8.first else { return nil }
  }
  guard let year = number(0..<4), let month = number(5..<7), let day = number(8..<10), let hour = number(11..<13),
    let minute = number(14..<16), let second = number(17..<19), (1...12).contains(month), hour < 24, minute < 60,
    second < 60
  else { return nil }
  let isLeap = year % 4 == 0 && (year % 100 != 0 || year % 400 == 0)
  let lengths: [Int64] = [31, isLeap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
  guard (1...lengths[Int(month) - 1]).contains(day) else { return nil }

  var milliseconds: Int64 = 0
  let fraction = bytes[19..<(bytes.count - 1)]
  if !fraction.isEmpty {
    let digits = fraction.dropFirst()
    guard fraction.first == UInt8(ascii: "."), !digits.isEmpty, digits.allSatisfy(isDigit) else { return nil }
    for index in 0..<3 {
      let digit = index < digits.count ? Int64(digits[digits.startIndex + index] - 0x30) : 0
      milliseconds = milliseconds * 10 + digit
    }
  }
  // Leap days since year 0, counting this year's only through the lengths of its months.
  let previous = year + 399  // Never negative.
  let leapDays = previous / 4 - previous / 100 + previous / 400
  let days = year * 365 + leapDays + lengths[..<(Int(month) - 1)].reduce(0, +) + day - 1
  let daysTo1970: Int64 = 719_624
  return (((days - daysTo1970) * 24 + hour) * 60 + minute) * 60_000 + second * 1000 + milliseconds
}
