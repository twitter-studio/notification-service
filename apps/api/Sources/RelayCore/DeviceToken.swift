import CloudflareWorkers
import WebCrypto

/// An APNs device token in lowercase hexadecimal. Never log it.
struct DeviceToken {
  let text: String

  /// Nil unless the text is 16 to 128 bytes in hexadecimal. Apple does not guarantee a fixed length.
  init?(_ text: String) {
    guard text.utf8.count.isMultiple(of: 2), text.matches(32...256, { hexDigit($0) != nil }) else { return nil }
    self.text = String(decoding: text.utf8.map { (0x41...0x5A).contains($0) ? $0 + 0x20 : $0 }, as: UTF8.self)
  }
}

/// The device row that a ciphertext belongs to. Copying the ciphertext to another row prevents
/// decryption (ADR-0005).
struct DeviceBinding {
  let installationID, environment, topic: String

  fileprivate func additionalData(keyID: String) -> [UInt8] {
    let fields = ["twitter-studio/apns-device-token", "v1", keyID, installationID, environment, topic]
    return Array(JSON(fields).text.utf8)
  }
}

/// What the database stores of a token. A type of its own keeps plaintext out of it.
struct SealedDeviceToken {
  /// `v1.<key ID>.<nonce>.<ciphertext>`
  let ciphertext: String
  /// `f1.<HMAC>`, for uniqueness. The key prevents guessing the token from it.
  let fingerprint: String

  fileprivate init(ciphertext: String, fingerprint: String) {
    self.ciphertext = ciphertext
    self.fingerprint = fingerprint
  }
}

/// The keys in `DEVICE_TOKEN_KEYS` and `DEVICE_TOKEN_FINGERPRINT_KEY`.
struct DeviceTokenKeys {
  private let currentID: String
  /// Older keys only decrypt, so that new ciphertext always uses the current key.
  private let current: AES.GCM.Key
  private let fingerprint: HMAC<SHA256>.Key

  /// Checks every key against `DEVICE_TOKEN_KEY_CHECKS`, including those it does not use. A mistyped old
  /// key might otherwise go unnoticed until decryption fails.
  init(_ env: Env) async throws {
    let checks = try KeyChecks(try env.string("DEVICE_TOKEN_KEY_CHECKS"))
    guard let json = try? JSON.parse(try env.string("DEVICE_TOKEN_KEYS")), let currentID = json["current"]?.string,
      let entries = json["keys"]?.object?.entries
    else { throw KeyConfigurationError() }
    var current: [UInt8]?
    var used: [String] = []
    for (id, value) in entries {
      guard KeyChecks.isKeyID(id), let key = value.string.flatMap(decodeKey32) else { throw KeyConfigurationError() }
      let check = try await KeyChecks.value(for: key)
      guard checks.keys[id] == check else { throw KeyConfigurationError() }
      used.append(check)
      if id == currentID { current = key }
    }
    guard let current, let fingerprint = decodeKey32(try env.string("DEVICE_TOKEN_FINGERPRINT_KEY")) else {
      throw KeyConfigurationError()
    }
    let check = try await KeyChecks.value(for: fingerprint)
    guard checks.fingerprint == check, !used.contains(check) else { throw KeyConfigurationError() }
    self.currentID = currentID
    self.current = try await AES.GCM.Key(data: current)
    self.fingerprint = try await HMAC<SHA256>.Key(data: fingerprint)
  }

  func seal(_ token: DeviceToken, for device: DeviceBinding) async throws -> SealedDeviceToken {
    let text = Array(token.text.utf8)
    let box = try await current.seal(text, authenticating: device.additionalData(keyID: currentID))
    let body = Base64URL.encode(box.ciphertext + box.tag)
    return SealedDeviceToken(
      ciphertext: "v1.\(currentID).\(Base64URL.encode(box.nonce.bytes)).\(body)",
      fingerprint: "f1.\(Base64URL.encode(try await fingerprint.authenticationCode(for: text)))")
  }
}
