import CloudflareWorkers
import DeviceCheckKit
import WebCrypto

/// Verifies the tokens with which a Mac enrolls, because it has no App Attest (ADR-0014).
struct DeviceCheck {
  /// Base64URL characters. A token of macOS 27.4 has 2,234 bytes.
  static let maximumTokenLength = 8192

  /// Apple does not say how long a token stays valid, only that it should be used once.
  private static let tokenRetentionMilliseconds: Int64 = 7 * 24 * 60 * 60 * 1000
  private static let timeout = Duration.seconds(10)

  private let keyID, teamID, pem: String

  /// Nil if `DEVICE_CHECK_KEY` is unset, which turns enrollment with DeviceCheck off.
  init?(_ env: Env) throws {
    guard let text = try? env.string("DEVICE_CHECK_KEY"), text.utf8.contains(where: { $0 > 0x20 }) else {
      return nil
    }
    let isID = { (byte: UInt8) in isDigit(byte) || (0x41...0x5A).contains(byte) }
    guard let object = try? JSON.parse(text).object, object.keys.count == 3,
      let keyID = object["key_id"]?.string, keyID.matches(10...10, isID),
      let teamID = object["team_id"]?.string, teamID.matches(10...10, isID),
      let pem = object["private_key"]?.string, (1...4096).contains(pem.characterCount)
    else {
      Log.text(.error, ["event": "device_check_configuration_invalid"])
      throw Problem.unavailable
    }
    self.keyID = keyID
    self.teamID = teamID
    self.pem = pem
  }

  /// Asks Apple about the token. Returns what to record so that it enrolls only once. Throws 401 for a token
  /// that Apple refuses, and 503 if Apple gives no answer.
  func verify(_ token: String, _ policy: AppAttestPolicy, now: Int64) async throws -> Challenge.Consumed {
    guard let bytes = Base64URL.decode(token), !bytes.isEmpty else { throw Problem.invalidCredentials }
    guard let request = try? await validationRequest(for: bytes, policy, now: now) else {
      Log.text(.error, ["event": "device_check_signing_failed"])
      throw Problem.unavailable
    }
    // The error is not logged, because it may include the request.
    guard let response = try? await Fetcher.global.open(request, timeout: Self.timeout) else {
      Log.text(.error, ["event": "device_check_transport_failed"])
      throw Problem.unavailable
    }
    let status = response.status.code
    await response.cancel()
    Telemetry.deviceCheckResponse(status: status).record()
    switch DeviceTokenValidation.Result(status: status) {
    case .valid: break
    case .invalid: throw Problem.invalidCredentials
    case .unauthorized, .unavailable: throw Problem.unavailable
    }
    let hash = Base64URL.encode(try await SHA256.hash(bytes))
    return Challenge.Consumed(nonce: "dc1.\(hash)", expiresAt: now + Self.tokenRetentionMilliseconds)
  }

  private struct SigningError: Error {}

  private func validationRequest(for token: [UInt8], _ policy: AppAttestPolicy, now: Int64) async throws -> Request {
    guard let der = APNsClient.der(ofPEM: pem),
      let provider = ProviderToken(teamID: teamID, keyID: keyID, issuedAt: now / 1000),
      let validation = DeviceTokenValidation(
        environment: policy.isProduction ? .production : .development, deviceToken: token,
        transactionID: JavaScript.randomUUID(), timestamp: now)
    else { throw SigningError() }
    let key = try await ECDSA<P256, SHA256>.PrivateKey(pkcs8: der)
    let authorization = provider.authorization(signature: try await key.signature(for: provider.signingInput))
    return try Request(
      method: .post, url: validation.url,
      headers: [.authorization: authorization, .contentType: "application/json"], body: validation.body)
  }
}
