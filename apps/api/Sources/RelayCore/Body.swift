import CloudflareWorkers

extension Problem {
  /// Omits which field is wrong to avoid echoing input.
  static let invalidBody = Problem(422, "Unprocessable Content", "The request body is invalid.")
}

extension Response {
  static func json(_ body: JSON, _ status: Int = 200) -> Response {
    Response(
      status: .init(code: status), headers: [.contentType: "application/json"], body: Array(body.text.utf8))
  }
}

extension Request {
  /// The body, with the same errors as the TypeScript version: 415 for another media type and 400 for
  /// malformed JSON.
  func json() throws -> JSON {
    guard let contentType = headers[.contentType], !contentType.isEmpty else {
      // Without a body there is nothing to have a type, so the fields are missing instead.
      throw body.isEmpty ? Problem.invalidBody : Problem(415, "Unsupported Media Type")
    }
    guard isJSONMediaType(contentType) else { throw Problem(415, "Unsupported Media Type") }
    guard !hasUnquotedComma(contentType) else { throw Problem(400, "Bad Request") }
    do {
      return try JSON.parse(String(decoding: body.withoutByteOrderMark, as: UTF8.self))
    } catch {
      throw Problem(400, "Bad Request")
    }
  }
}

/// `^application/([a-z.-]+\+)?json(;\s*[a-z0-9-]+=[^;]+)*$`, ignoring case
private func isJSONMediaType(_ text: String) -> Bool {
  let parts = text.utf8.split(separator: UInt8(ascii: ";"), omittingEmptySubsequences: false)
  // Only ASCII, because Unicode lowercasing turns the Kelvin sign into a k.
  let essence = parts[0].map { (0x41...0x5A).contains($0) ? $0 + 0x20 : $0 }
  let type = Array("application/".utf8)
  guard essence.starts(with: type) else { return false }
  let subtype = essence.dropFirst(type.count)
  if !subtype.elementsEqual("json".utf8) {
    let suffix = Array("+json".utf8)
    guard subtype.count > suffix.count, subtype.suffix(suffix.count).elementsEqual(suffix) else { return false }
    guard
      subtype.dropLast(suffix.count).allSatisfy({
        (0x61...0x7A).contains($0) || $0 == UInt8(ascii: ".") || $0 == UInt8(ascii: "-")
      })
    else { return false }
  }
  return parts.dropFirst().allSatisfy { part in
    let parameter = part.drop { $0 == 0x20 || $0 == 0x09 }
    guard let equals = parameter.firstIndex(of: UInt8(ascii: "=")) else { return false }
    let name = parameter[..<equals]
    return !name.isEmpty && name.allSatisfy { isLetterOrDigit($0) || $0 == UInt8(ascii: "-") }
      && parameter.index(after: equals) < parameter.endIndex
  }
}

/// Joined duplicate headers have a comma outside quotes.
private func hasUnquotedComma(_ text: String) -> Bool {
  let bytes = Array(text.utf8)
  let quote = UInt8(ascii: "\"")
  var index = 0
  while index < bytes.count {
    if bytes[index] == UInt8(ascii: ",") { return true }
    if bytes[index] == quote {
      var end = index + 1
      while end < bytes.count, bytes[end] != quote { end += bytes[end] == UInt8(ascii: "\\") ? 2 : 1 }
      // Without a closing quote, it does not quote anything.
      if end < bytes.count { index = end }
    }
    index += 1
  }
  return false
}
