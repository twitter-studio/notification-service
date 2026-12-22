import WebCrypto

/// An invalid key or setting (500). The log shows only that an unhandled error happened.
struct KeyConfigurationError: Error {}

/// Key check values in the nonsecret `DEVICE_TOKEN_KEY_CHECKS` setting, which detect mistyped keys
/// (ADR-0005).
struct KeyChecks {
  let fingerprint: String
  let keys: [String: String]

  init(_ text: String) throws(KeyConfigurationError) {
    guard let json = try? JSON.parse(text), let fingerprint = json["fingerprint"]?.string,
      let entries = json["keys"]?.object?.entries
    else { throw KeyConfigurationError() }
    var keys: [String: String] = [:]
    for (id, check) in entries {
      guard isKeyID(id), let check = check.string else { throw KeyConfigurationError() }
      keys[id] = check
    }
    self.fingerprint = fingerprint
    self.keys = keys
  }

  /// Detects a key reused for another purpose.
  func contains(_ check: String) -> Bool { fingerprint == check || keys.values.contains(check) }

  static func value(for key: [UInt8]) async throws -> String {
    hex(try await SHA256.hash(Array("twitter-studio/key-check/v1".utf8) + key).prefix(8))
  }
}

private func isKeyID(_ text: String) -> Bool {
  text.matches(1...32) { isLetterOrDigit($0) || $0 == UInt8(ascii: "_") || $0 == UInt8(ascii: "-") }
}
