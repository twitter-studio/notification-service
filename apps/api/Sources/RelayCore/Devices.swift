import CloudflareWorkers
import WebCrypto

struct Device {
  let id, state: String
  let isVerified: Bool

  /// The device of the session's installation, if that is active.
  static func statement(for session: Session) -> D1Statement {
    D1Statement(
      """
      SELECT id, state, verified_at FROM devices
      WHERE installation_id = ?2 AND installation_id IN (\(activeInstallations))
      """, [.text(session.accountID), .text(session.installationID)])
  }

  /// The active installations of the account `?1`.
  static let activeInstallations = """
    SELECT installations.id FROM installations
    INNER JOIN notification_accounts ON notification_accounts.id = installations.account_id
    WHERE installations.account_id = ?1 AND installations.revoked_at IS NULL
      AND notification_accounts.state = 'active'
    """

  init?(_ result: D1Result) throws {
    guard let row = result.rows.first else { return nil }
    id = try row.required("id")
    state = try row.required("state")
    isVerified = try row.integer("verified_at") != nil
  }

  var json: JSON { ["device_id": .string(id), "state": .string(state), "verified": .bool(isVerified)] }
}

/// Registration, verification, and pausing of the caller's device (ADR-0008). Each installation has one
/// device, so the ID in the path is the installation ID.
enum Devices {
  private static let verificationLifetimeMilliseconds: Int64 = 10 * 60 * 1000

  private struct Registration {
    let token, environment, topic: String
    /// Nil keeps the current setting.
    let isEnabled: Bool?
    let proof: InstallationProof

    init(_ json: JSON) throws {
      token = try json.string("apns_token", maximum: 256)
      environment = try json.string("apns_environment", maximum: 10)
      topic = try json.string("topic", maximum: 255)
      isEnabled = json["enabled"]?.bool
      proof = try InstallationProof(json)
      guard environment == "sandbox" || environment == "production", json["enabled"] == nil || isEnabled != nil else {
        throw Problem.invalidBody
      }
    }

    func message(_ token: DeviceToken) -> (_ challenge: String, _ installationID: String) -> String {
      { challenge, installationID in
        let isEnabled = self.isEnabled.map { $0 ? "true" : "false" } ?? ""
        return "twitter-studio/device/v1\n\(challenge)\n\(installationID)\n\(self.environment)\n\(self.topic)"
          + "\n\(token.text)\n\(isEnabled)"
      }
    }
  }

  /// `PUT /v1/devices/{id}`
  static func register(_ id: String, _ request: Request, _ env: Env) async throws -> Response {
    let session = try await Session.require(request, env)
    guard id.isUUID else { throw Problem.invalidBody }
    let body = try Registration(request.json())
    guard try isPublicOperationEnabled(env, "PUBLIC_DELIVERY_ENABLED") else { throw Problem.deliveryPaused }
    try requireOwn(id, session)
    guard let topic = configuredTopic(env), body.topic == topic else {
      throw Problem(422, "Unprocessable Content", "The topic is not allowed.")
    }
    guard let token = DeviceToken(body.token) else {
      throw Problem(422, "Unprocessable Content", "The APNs token is invalid.")
    }

    let now = JavaScript.now()
    let challenge = try await body.proof.verify(.device, session, message: body.message(token), now: now, env)
    try await enforceRateLimit(env, "INSTALLATION_RATE_LIMITER", key: "device:\(session.installationID)")

    let binding = DeviceBinding(installationID: session.installationID, environment: body.environment, topic: topic)
    let sealed = try await DeviceTokenKeys(env).seal(token, for: binding)
    let database = try env.d1(.main)
    let deviceID: String?
    do {
      deviceID = try await store(sealed, binding, session, challenge, now: now, database)
    } catch where isUniqueViolation(error, "used_challenges.nonce") {
      throw Problem.usedChallenge
    }
    guard let deviceID else { throw Problem.inactiveInstallation }
    if let isEnabled = body.isEnabled {
      _ = try await setState(ofDevice: deviceID, session, isPaused: !isEnabled, now: now, database)
    }

    // Anyone who knows a token can register it, so limit only the pushes to it. At the limit, accept the
    // registration without a push and keep an earlier code, so others cannot lock out the owner.
    var isSent = false
    if try await awaitsVerification(deviceID, sealed, binding, session, database),
      try await env.rateLimiter("TOKEN_RATE_LIMITER").allows("device-token:\(shortHash(of: sealed.fingerprint))")
    {
      let code = try await BearerToken(.verification)
      if try await storeCode(code.hash, deviceID, sealed, binding, session, now: now, database) {
        isSent = try await sendCode(code, to: token, deviceID, sealed, binding, env)
      }
    }

    guard let device = try Device(try await database.run(Device.statement(for: session))) else {
      throw Problem.inactiveInstallation
    }
    var json = device.json
    json["verification_sent"] = .bool(isSent)
    return .json(json)
  }

  /// `POST /v1/devices/{id}/verification`, with the code from the push.
  static func verify(_ id: String, _ request: Request, _ env: Env) async throws -> Response {
    let session = try await Session.require(request, env)
    guard id.isUUID else { throw Problem.invalidBody }
    let code = try request.json().string("code", maximum: 64)
    try requireOwn(id, session)
    // Count by session, so wrong codes from a leaked one cannot block the owner's others.
    try await enforceRateLimit(env, "INSTALLATION_RATE_LIMITER", key: "device-verification:\(session.id)")
    let database = try env.d1(.main)
    guard let device = try Device(try await database.run(Device.statement(for: session))) else {
      throw Problem(404, "Not Found")
    }
    guard try await confirm(device.id, BearerToken.Hash(of: code), session, database) else {
      throw Problem(422, "Unprocessable Content", "The verification code is invalid.")
    }
    return .json(["device_id": .string(device.id), "state": .string(device.state), "verified": true])
  }

  /// `DELETE /v1/devices/{id}`
  static func pause(_ id: String, _ request: Request, _ env: Env) async throws -> Response {
    let session = try await Session.require(request, env)
    guard id.isUUID else { throw Problem.invalidBody }
    try requireOwn(id, session)
    try await enforceRateLimit(env, "INSTALLATION_RATE_LIMITER", key: "device-disable:\(session.installationID)")
    let database = try env.d1(.main)
    guard let device = try Device(try await database.run(Device.statement(for: session))),
      try await setState(ofDevice: device.id, session, isPaused: true, now: JavaScript.now(), database)
    else { throw Problem(404, "Not Found") }
    return Response(status: .noContent)
  }

  /// The single APNs topic (bundle ID) for registration and delivery.
  static func configuredTopic(_ env: Env) -> String? {
    guard let topic = try? env.string("APNS_TOPICS"),
      topic.matches(1...255, { isLetterOrDigit($0) || $0 == UInt8(ascii: ".") || $0 == UInt8(ascii: "-") })
    else { return nil }
    return topic
  }

  /// Returns 404 for other installations whether or not they exist.
  private static func requireOwn(_ id: String, _ session: Session) throws {
    guard id == session.installationID else { throw Problem(404, "Not Found") }
  }

  /// Hides the fingerprint from the rate limiter.
  private static func shortHash(of text: String) async throws -> String {
    hex(try await SHA256.hash(Array(text.utf8)).prefix(16))
  }

  /// The TypeScript gateway sends it until APNs moves to Swift (`src/swift/relay.ts`, ADR-0017).
  private static func sendCode(
    _ code: BearerToken, to token: DeviceToken, _ deviceID: String, _ sealed: SealedDeviceToken,
    _ binding: DeviceBinding, _ env: Env
  ) async throws -> Bool {
    let push: JSON = [
      "deviceId": .string(deviceID),
      "tokenFingerprint": .string(sealed.fingerprint),
      "registrationCiphertext": .string(sealed.ciphertext),
      "apnsToken": .string(token.text),
      "apnsEnvironment": .string(binding.environment),
      "topic": .string(binding.topic),
      "code": .string(code.text),
    ]
    let request = try Request(method: .post, url: "https://apns.invalid/verification", body: Array(push.text.utf8))
    let response = try await env.service("APNS_GATEWAY").fetch(request)
    guard response.status.code == 200, let isSent = try? JSON.parse(response.text).bool else {
      throw WorkersError.unexpectedValue("APNS_GATEWAY")
    }
    return isSent
  }
}

// D1. The SQL matches `packages/db/src/devices.ts`.
extension Devices {
  /// Stores the token in the installation's row and returns the ID of the device, or nil if the
  /// installation is not active. A changed token needs verification again. A device that the user paused
  /// stays paused, and one that APNs invalidated becomes active.
  private static func store(
    _ sealed: SealedDeviceToken, _ binding: DeviceBinding, _ session: Session, _ challenge: Challenge.Consumed,
    now: Int64, _ database: D1Database
  ) async throws -> String? {
    let results = try await database.batch([
      Installations.consume(challenge),
      D1Statement(
        """
        INSERT INTO devices
          (id, installation_id, apns_token_ciphertext, token_fingerprint, apns_environment, topic, state, verified_at,
            updated_at)
        SELECT ?3, id, ?4, ?5, ?6, ?7, 'active', NULL, ?8 FROM (\(Device.activeInstallations)) WHERE id = ?2
        ON CONFLICT (installation_id) DO UPDATE SET
          verified_at = CASE
            WHEN devices.token_fingerprint = excluded.token_fingerprint
              AND devices.apns_environment = excluded.apns_environment
              AND devices.topic = excluded.topic
            THEN devices.verified_at ELSE NULL END,
          apns_token_ciphertext = excluded.apns_token_ciphertext,
          token_fingerprint = excluded.token_fingerprint,
          apns_environment = excluded.apns_environment,
          topic = excluded.topic,
          state = CASE devices.state WHEN 'disabled_by_user' THEN 'disabled_by_user' ELSE 'active' END,
          updated_at = excluded.updated_at
        RETURNING id
        """,
        [
          .text(session.accountID),
          .text(session.installationID),
          .text(JavaScript.randomUUID()),
          .text(sealed.ciphertext),
          .text(sealed.fingerprint),
          .text(binding.environment),
          .text(binding.topic),
          .integer(now),
        ]),
    ])
    return try results[1].rows.first?.required("id")
  }

  /// Pauses the device, or resumes one that the user paused. Returns whether a device changed.
  private static func setState(
    ofDevice id: String, _ session: Session, isPaused: Bool, now: Int64, _ database: D1Database
  ) async throws -> Bool {
    let owned = "id = ?1 AND installation_id IN (SELECT id FROM installations WHERE account_id = ?2)"
    let sql =
      isPaused
      ? "UPDATE devices SET state = 'disabled_by_user', updated_at = ?3 WHERE \(owned) RETURNING id"
      : "UPDATE devices SET state = 'active', updated_at = ?3 WHERE \(owned) AND state = 'disabled_by_user' RETURNING id"
    return try await !database.run(sql, [.text(id), .text(session.accountID), .integer(now)]).rows.isEmpty
  }

  /// Whether the device still has this token and has not verified it.
  private static func awaitsVerification(
    _ id: String, _ sealed: SealedDeviceToken, _ binding: DeviceBinding, _ session: Session, _ database: D1Database
  ) async throws -> Bool {
    let result = try await database.run(
      """
      SELECT 1 AS awaiting FROM devices
      WHERE id = ?2 AND installation_id IN (\(Device.activeInstallations))
        AND token_fingerprint = ?3 AND apns_environment = ?4 AND topic = ?5 AND verified_at IS NULL
      """,
      [
        .text(session.accountID),
        .text(id),
        .text(sealed.fingerprint),
        .text(binding.environment),
        .text(binding.topic),
      ])
    return !result.rows.isEmpty
  }

  /// Binds the code to the token that will receive it. Taking the token from the row instead could record
  /// another token that a concurrent request registered, and let this one claim it.
  private static func storeCode(
    _ hash: BearerToken.Hash, _ id: String, _ sealed: SealedDeviceToken, _ binding: DeviceBinding, _ session: Session,
    now: Int64, _ database: D1Database
  ) async throws -> Bool {
    let result = try await database.run(
      """
      INSERT INTO device_verifications
        (device_id, code_hash, token_fingerprint, apns_environment, topic, expires_at, created_at)
      SELECT devices.id, ?3, ?6, ?7, ?8, ?4, ?5 FROM devices
      WHERE devices.id = ?2 AND devices.installation_id IN (\(Device.activeInstallations))
        AND devices.token_fingerprint = ?6 AND devices.apns_environment = ?7 AND devices.topic = ?8
        AND devices.verified_at IS NULL
      ON CONFLICT (device_id) DO UPDATE SET
        code_hash = excluded.code_hash,
        token_fingerprint = excluded.token_fingerprint,
        apns_environment = excluded.apns_environment,
        topic = excluded.topic,
        expires_at = excluded.expires_at,
        created_at = excluded.created_at
      RETURNING device_id
      """,
      [
        .text(session.accountID),
        .text(id),
        .text(hash.text),
        .integer(now + verificationLifetimeMilliseconds),
        .integer(now),
        .text(sealed.fingerprint),
        .text(binding.environment),
        .text(binding.topic),
      ])
    return !result.rows.isEmpty
  }

  /// Marks the token as verified if the code matches, and takes it from any previous owner (ADR-0004).
  private static func confirm(
    _ id: String, _ hash: BearerToken.Hash, _ session: Session, _ database: D1Database
  ) async throws -> Bool {
    let target = """
      SELECT devices.id FROM devices
      INNER JOIN device_verifications ON device_verifications.device_id = devices.id
      WHERE devices.id = ?2 AND device_verifications.code_hash = ?3 AND device_verifications.expires_at > ?4
        AND device_verifications.token_fingerprint = devices.token_fingerprint
        AND device_verifications.apns_environment = devices.apns_environment
        AND device_verifications.topic = devices.topic
        AND devices.installation_id IN (\(Device.activeInstallations))
      """
    let bindings: [D1Value] = [.text(session.accountID), .text(id), .text(hash.text), .integer(JavaScript.now())]
    let results = try await database.batch([
      // Both writes have the same condition, so other rows stay verified if this one cannot be.
      D1Statement(
        """
        UPDATE devices SET verified_at = NULL, updated_at = ?4
        WHERE id != ?2 AND verified_at IS NOT NULL
          AND (token_fingerprint, apns_environment, topic) =
            (SELECT token_fingerprint, apns_environment, topic FROM devices WHERE id = ?2)
          AND EXISTS (\(target))
        """, bindings),
      D1Statement("UPDATE devices SET verified_at = ?4, updated_at = ?4 WHERE id IN (\(target)) RETURNING id", bindings),
      // Codes are single-use, even if they expired or the token changed.
      D1Statement(
        "DELETE FROM device_verifications WHERE device_id = ?1 AND code_hash = ?2", [.text(id), .text(hash.text)]),
    ])
    return !results[1].rows.isEmpty
  }
}
