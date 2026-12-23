import WebCrypto

/// The device's installation key, ECDSA P-256 in the Secure Enclave (ADR-0006). The purpose and the
/// signed fields are separated with newlines.
enum InstallationKey {
  static func enrollmentMessage(_ challenge: String, publicKey: String) -> String {
    "twitter-studio/enroll/v1\n\(challenge)\n\(publicKey)"
  }

  static func sessionMessage(_ challenge: String, installationID: String) -> String {
    "twitter-studio/session/v1\n\(challenge)\n\(installationID)"
  }

  static func deleteAccountMessage(_ challenge: String, _ installationID: String) -> String {
    "twitter-studio/delete-account/v1\n\(challenge)\n\(installationID)"
  }

  static func relayCredentialMessage(_ challenge: String, _ installationID: String) -> String {
    "twitter-studio/relay-credential/v1\n\(challenge)\n\(installationID)"
  }

  /// The X9.63 uncompressed point, or nil for another format.
  static func parse(_ encoded: String) -> [UInt8]? {
    guard let point = Base64URL.decode(encoded), point.count == 65, point[0] == 4 else { return nil }
    return point
  }

  /// False for a public key off the curve and for a malformed signature.
  static func isValid(_ signature: String, for message: String, publicKey: [UInt8]) async -> Bool {
    guard let signature = Base64URL.decode(signature), signature.count == 64 else { return false }
    do {
      return try await ECDSA<P256, SHA256>.PublicKey(x963: publicKey).isValid(signature, for: Array(message.utf8))
    } catch {
      return false
    }
  }
}
