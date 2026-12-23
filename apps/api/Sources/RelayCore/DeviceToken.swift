import CloudflareWorkers
import WebCrypto

/// An APNs device token in lowercase hexadecimal. Never log it.
package struct DeviceToken {
  package let text: String

  /// Nil unless the text is 16 to 128 bytes in hexadecimal. Apple does not guarantee a fixed length.
  init?(_ text: String) {
    guard text.utf8.count.isMultiple(of: 2), text.matches(32...256, { hexDigit($0) != nil }) else { return nil }
    self.text = String(decoding: text.utf8.map { (0x41...0x5A).contains($0) ? $0 + 0x20 : $0 }, as: UTF8.self)
  }
}

/// The device row that a ciphertext belongs to. Copying the ciphertext to another row prevents
/// decryption (ADR-0005).
package struct DeviceBinding {
  package let installationID, environment, topic: String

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

/// A stored token that no key opens, or that belongs to another row.
struct UnreadableDeviceToken: Error {}

/// The keys in `DEVICE_TOKEN_KEYS` and `DEVICE_TOKEN_FINGERPRINT_KEY`.
struct DeviceTokenKeys {
  private let currentID: String
  private let keys: [String: AES.GCM.Key]
  private let fingerprint: HMAC<SHA256>.Key

  /// Checks every key against `DEVICE_TOKEN_KEY_CHECKS`, including those it does not use. A mistyped old
  /// key might otherwise go unnoticed until decryption fails.
  init(_ env: Env) async throws {
    let checks = try KeyChecks(try env.string("DEVICE_TOKEN_KEY_CHECKS"))
    guard let json = try? JSON.parse(try env.string("DEVICE_TOKEN_KEYS")), let currentID = json["current"]?.string,
      let entries = json["keys"]?.object?.entries
    else { throw KeyConfigurationError() }
    var keys: [String: AES.GCM.Key] = [:]
    var used: [String] = []
    for (id, value) in entries {
      guard KeyChecks.isKeyID(id), let key = value.string.flatMap(decodeKey32) else { throw KeyConfigurationError() }
      let check = try await KeyChecks.value(for: key)
      guard checks.keys[id] == check else { throw KeyConfigurationError() }
      used.append(check)
      keys[id] = try await AES.GCM.Key(data: key)
    }
    guard keys[currentID] != nil, let fingerprint = decodeKey32(try env.string("DEVICE_TOKEN_FINGERPRINT_KEY")) else {
      throw KeyConfigurationError()
    }
    let check = try await KeyChecks.value(for: fingerprint)
    guard checks.fingerprint == check, !used.contains(check) else { throw KeyConfigurationError() }
    self.currentID = currentID
    self.keys = keys
    self.fingerprint = try await HMAC<SHA256>.Key(data: fingerprint)
  }

  func seal(_ token: DeviceToken, for device: DeviceBinding) async throws -> SealedDeviceToken {
    // Older keys only decrypt.
    guard let current = keys[currentID] else { throw KeyConfigurationError() }
    let text = Array(token.text.utf8)
    let box = try await current.seal(text, authenticating: device.additionalData(keyID: currentID))
    let body = Base64URL.encode(box.ciphertext + box.tag)
    return SealedDeviceToken(
      ciphertext: "v1.\(currentID).\(Base64URL.encode(box.nonce.bytes)).\(body)",
      fingerprint: try await fingerprint(of: token))
  }

  /// `ar1.<key ID>.<nonce and ciphertext>`. The purpose and the App Attest key ID in the additional data prevent
  /// decryption for another purpose or key (ADR-0014).
  func sealReceipt(_ receipt: [UInt8], keyID: String) async throws -> String {
    guard let current = keys[currentID] else { throw KeyConfigurationError() }
    let additionalData = JSON(["twitter-studio/app-attest-receipt", "ar1", currentID, keyID]).text
    let box = try await current.seal(receipt, authenticating: Array(additionalData.utf8))
    return "ar1.\(currentID).\(Base64URL.encode(box.combined))"
  }

  private func fingerprint(of token: DeviceToken) async throws -> String {
    "f1.\(Base64URL.encode(try await fingerprint.authenticationCode(for: Array(token.text.utf8))))"
  }

  /// Throws if the ciphertext was changed, copied from another row, or encrypted with an unknown key.
  func open(_ device: DeliveryDevice) async throws -> DeviceToken {
    let parts = device.ciphertext.utf8.split(separator: UInt8(ascii: "."), omittingEmptySubsequences: false).map {
      String(decoding: $0, as: UTF8.self)
    }
    guard parts.count == 4, parts[0] == "v1", let key = keys[parts[1]], let nonce = Base64URL.decode(parts[2]),
      nonce.count == AES.GCM.nonceByteCount, let body = Base64URL.decode(parts[3]), body.count > AES.GCM.tagByteCount
    else { throw UnreadableDeviceToken() }
    let box = try AES.GCM.SealedBox(combined: nonce + body)
    let plaintext = try await key.open(box, authenticating: device.binding.additionalData(keyID: parts[1]))
    guard let token = DeviceToken(String(decoding: plaintext, as: UTF8.self)),
      try await fingerprint(of: token) == device.fingerprint
    else { throw UnreadableDeviceToken() }
    return token
  }

  /// Identifies an event in the database and to APNs. Event IDs may contain an X ID, which a plain hash
  /// would let others guess. The prefix keeps it apart from fingerprints of tokens.
  func eventKey(accountID: String, eventID: String) async throws -> String {
    let message = "twitter-studio/event-key/v1\n\(accountID)\n\(eventID)"
    return Base64URL.encode(try await fingerprint.authenticationCode(for: Array(message.utf8)))
  }
}
