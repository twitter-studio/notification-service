import CloudflareWorkers
import WebCrypto

/// Challenges that the device key signs (ADR-0006). Each is signed with a server secret instead of
/// written to D1, so anonymous callers cannot consume writes.
enum Challenge {
  enum Purpose: String, CaseIterable {
    case enroll, session, device
    case relayCredential = "relay_credential"
    case deleteAccount = "delete_account"
  }

  static let lifetimeMilliseconds: Int64 = 5 * 60 * 1000

  /// `POST /v1/enrollments/challenge`
  static func respond(to request: Request, _ env: Env) async throws -> Response {
    let body = try request.json()
    guard let name = body["purpose"]?.string, let purpose = Purpose.allCases.first(where: { $0.rawValue == name })
    else { throw Problem.invalidBody }
    try await enforceRateLimit(env, "CLIENT_RATE_LIMITER", key: ClientAddress.key(request.headers))
    let expiresAt = JavaScript.now() + lifetimeMilliseconds
    let challenge = try await issue(purpose, expiresAt: expiresAt, key: signingKey(env))
    return .json(["challenge": .string(challenge), "expires_at": .string(try JavaScript.isoString(expiresAt))])
  }

  /// `c1.<payload>.<HMAC>`
  private static func issue(_ purpose: Purpose, expiresAt: Int64, key: HMAC<SHA256>.Key) async throws -> String {
    let payload: JSON = [
      "v": 1,
      "n": .string(Base64URL.encode(try SecureRandom.bytes(count: 32))),
      "p": .string(purpose.rawValue),
      "e": JSON(expiresAt),
    ]
    let signed = "c1.\(Base64URL.encode(Array(payload.text.utf8)))"
    return "\(signed).\(Base64URL.encode(try await key.authenticationCode(for: Array(signed.utf8))))"
  }

  /// What to record when a challenge is used.
  struct Consumed {
    let nonce: String
    let expiresAt: Int64
  }

  /// Allows for clock skew between servers. Challenges that expire later than this cannot have been
  /// issued.
  private static let clockSkewMilliseconds: Int64 = 60 * 1000

  /// Throws 401 for a malformed, expired, or wrong-purpose challenge.
  static func verify(_ challenge: String, _ purpose: Purpose, now: Int64, _ env: Env) async throws -> Consumed {
    let key = try await signingKey(env)
    let invalid = Problem(401, "Unauthorized", "The challenge is invalid.")
    let parts = challenge.utf8.split(separator: UInt8(ascii: "."), omittingEmptySubsequences: false).map {
      String(decoding: $0, as: UTF8.self)
    }
    guard parts.count == 3, parts[0] == "c1", let payload = Base64URL.decode(parts[1]),
      let mac = Base64URL.decode(parts[2]),
      try await key.isValid(mac, for: Array("c1.\(parts[1])".utf8)),
      let json = try? JSON.parse(String(decoding: payload, as: UTF8.self)),
      json["v"]?.integer == 1, let nonce = json["n"]?.string, nonce.matches(43...43, isBase64URL),
      json["p"]?.string == purpose.rawValue, let expiresAt = json["e"]?.integer,
      expiresAt > now, expiresAt <= now + lifetimeMilliseconds + clockSkewMilliseconds
    else { throw invalid }
    return Consumed(nonce: nonce, expiresAt: expiresAt)
  }

  /// Refuses a key that is also a device token key, so a leak affects one purpose.
  private static func signingKey(_ env: Env) async throws -> HMAC<SHA256>.Key {
    guard let bytes = decodeKey32(try env.string("CHALLENGE_SIGNING_KEY")) else { throw KeyConfigurationError() }
    let checks = try KeyChecks(try env.string("DEVICE_TOKEN_KEY_CHECKS"))
    guard !checks.contains(try await KeyChecks.value(for: bytes)) else { throw KeyConfigurationError() }
    return try await HMAC<SHA256>.Key(data: bytes)
  }
}
