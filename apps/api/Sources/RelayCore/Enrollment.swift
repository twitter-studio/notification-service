import CloudflareWorkers

/// `POST /v1/enrollments` (design §3, ADR-0006 and ADR-0014)
enum Enrollment {
  private struct Body {
    let challenge, publicKey, signature: String
    let inviteCode, deviceCheckToken: String?
    let proof: AppAttestProof?

    init(_ json: JSON) throws {
      challenge = try json.string("challenge", maximum: 512)
      publicKey = try json.string("public_key", maximum: 128)
      signature = try json.string("signature", maximum: 128)
      inviteCode = json["invite_code"] == nil ? nil : try json.string("invite_code", maximum: 256)
      proof = try AppAttestProof(json["app_attest"])
      deviceCheckToken =
        json["device_check_token"] == nil
        ? nil : try json.string("device_check_token", maximum: DeviceCheck.maximumTokenLength)
    }
  }

  static func respond(
    to request: Request, _ env: Env, _ verifier: AppAttestVerifier
  ) async throws -> Response {
    let body = try Body(request.json())
    try await enforceRateLimit(env, "CLIENT_RATE_LIMITER", key: ClientAddress.key(request.headers))
    guard try isPublicOperationEnabled(env, "PUBLIC_ENROLLMENT_ENABLED") else { throw notAvailable }
    if try AppAttestPolicy(env).isInviteOnly { try await checkInvite(body.inviteCode ?? "", env) }

    let now = JavaScript.now()
    let challenge = try await Challenge.verify(body.challenge, .enroll, now: now, env)
    guard let publicKey = InstallationKey.parse(body.publicKey) else {
      throw Problem(422, "Unprocessable Content", "The public key is invalid.")
    }
    let message = InstallationKey.enrollmentMessage(body.challenge, publicKey: body.publicKey)
    guard await InstallationKey.isValid(body.signature, for: message, publicKey: publicKey) else {
      throw Problem(401, "Unauthorized", "The signature is invalid.")
    }

    let installations = Installations(database: try env.d1(.main))
    let existing = try await installations.find(publicKey: body.publicKey)
    let attestation = try await SessionAttestation.verify(
      body.proof, deviceCheckToken: body.deviceCheckToken, existing: existing?.installation?.attestation,
      clientData: message, now: now, verifier, env)
    let relaySecret = try await BearerToken(.relay)
    let session = try await NewSession(now: now)
    do {
      let enrolled: Installations.Created
      if let existing, let installation = existing.installation {
        enrolled = .init(accountID: installation.accountID, installationID: existing.id, relayCredentialID: nil)
      } else {
        enrolled = try await installations.enroll(
          publicKey: body.publicKey, attestation: attestation, relaySecret: relaySecret.hash, challenge: challenge,
          session: session, now: now)
      }
      if let relayCredentialID = enrolled.relayCredentialID {
        return .json(
          [
            "account_id": .string(enrolled.accountID),
            "installation_id": .string(enrolled.installationID),
            "session": try session.json(),
            "relay_secret": .string(relaySecret.text),
            "relay_credential_id": .string(relayCredentialID),
          ], 201)
      }
      // Re-enrollment with the same key can follow a lost response. The signature proves ownership, so
      // issue only a session. Share the per-installation limit with session renewal to prevent bypass.
      try await enforceRateLimit(env, "INSTALLATION_RATE_LIMITER", key: "installation:\(enrolled.installationID)")
      guard
        try await installations.createSession(
          accountID: enrolled.accountID, installationID: enrolled.installationID, challenge: challenge,
          session: session, attestation: attestation, now: now)
      else { throw Problem.inactiveInstallation }
      return .json([
        "account_id": .string(enrolled.accountID),
        "installation_id": .string(enrolled.installationID),
        "session": try session.json(),
      ])
    } catch where isUniqueViolation(error, "installation_attestations.key_id") {
      throw Problem.invalidCredentials
    } catch where isUniqueViolation(error, "used_challenges.nonce") {
      if case .deviceCheck = attestation { throw Problem.usedChallengeOrToken }
      throw Problem.usedChallenge
    } catch where isUniqueViolation(error, "installations.public_key") {
      // This key belongs to a revoked installation or disabled account. Account deletion removes
      // installation rows, allowing the key to enroll a new account (ADR-0006).
      throw Problem(403, "Forbidden", "The installation key cannot be enrolled.")
    }
  }

  private static let notAvailable = Problem(403, "Forbidden", "Enrollment is not available.")

  /// Workers run Wasm on one thread.
  private nonisolated(unsafe) static var hasWarnedOfShortCode = false

  /// Codes need at least 22 Base64URL characters, which is 128 bits. A missing or short setting gets
  /// the same answer as a wrong code, to conceal the configuration.
  private static func checkInvite(_ code: String, _ env: Env) async throws {
    let expected = (try? env.string("ENROLLMENT_INVITE_CODE")) ?? ""
    let isOpen = expected.utf8.count >= 22 && expected.utf8.allSatisfy(isBase64URL)
    if !expected.isEmpty, !isOpen, !hasWarnedOfShortCode {
      // Log once per isolate to prevent log flooding.
      hasWarnedOfShortCode = true
      Log.text(.error, ["event": "enrollment_invite_code_too_short"])
    }
    // Compare even when enrollment is closed to avoid leaking secret configuration through timing.
    let isMatch = try await constantTimeEqual(code, expected)
    guard isOpen, isMatch else { throw notAvailable }
  }
}

/// `POST /v1/sessions`
enum SessionRenewal {
  /// The P-256 generator point, for missing installations. The same verification work avoids revealing
  /// through timing which installations exist.
  private static let unknownKey =
    "BGsX0fLhLEJH-Lzm5WOkQPJ3A32BLeszoPShOUXYmMKWT-NC4v4af5uO5-tKfA-eFivOM1drMV7Oy7ZAaDe_UfU"

  static func respond(
    to request: Request, _ env: Env, _ verifier: AppAttestVerifier
  ) async throws -> Response {
    let json = try request.json()
    guard let installationID = json["installation_id"]?.string, installationID.isUUID else { throw Problem.invalidBody }
    let proof = try AppAttestProof(json["app_attest"])
    let text = try json.string("challenge", maximum: 512)
    let signature = try json.string("signature", maximum: 128)
    try await enforceRateLimit(env, "CLIENT_RATE_LIMITER", key: ClientAddress.key(request.headers))

    let now = JavaScript.now()
    let challenge = try await Challenge.verify(text, .session, now: now, env)
    let installations = Installations(database: try env.d1(.main))
    let installation = try await installations.active(installationID)
    // Missing installations and invalid signatures return the same response to prevent ID enumeration.
    let message = InstallationKey.sessionMessage(text, installationID: installationID)
    let isValid = await InstallationKey.isValid(
      signature, for: message, publicKey: InstallationKey.parse(installation?.publicKey ?? unknownKey) ?? [])
    guard let installation, isValid else { throw Problem.invalidCredentials }
    // Count only verified signatures so others cannot exhaust the quota.
    try await enforceRateLimit(env, "INSTALLATION_RATE_LIMITER", key: "installation:\(installationID)")

    let attestation: SessionAttestation
    if proof == nil, installation.isEnrolledWithDeviceCheck {
      attestation = .enrolledWithDeviceCheck
    } else {
      attestation = try await SessionAttestation.verify(
        proof, existing: installation.attestation, clientData: message, now: now, verifier, env)
    }
    let session = try await NewSession(now: now)
    do {
      guard
        try await installations.createSession(
          accountID: installation.accountID, installationID: installationID, challenge: challenge, session: session,
          attestation: attestation, now: now)
      else { throw Problem.invalidCredentials }
    } catch where isUniqueViolation(error, "installation_attestations.key_id") {
      throw Problem.invalidCredentials
    } catch where isUniqueViolation(error, "used_challenges.nonce") {
      throw Problem.usedChallenge
    }
    return .json(["session": try session.json()], 201)
  }
}

extension Problem {
  static let invalidCredentials = Problem(401, "Unauthorized", "The credentials are invalid.")
  static let missingCredentials = Problem(
    401, "Unauthorized", headers: [.wwwAuthenticate: #"Bearer realm="notification-service""#])
  static let unavailable = Problem(503, "Service Unavailable", headers: [.retryAfter: "60"])
  static let deliveryPaused = Problem(503, "Service Unavailable", headers: [.retryAfter: "900"])
  static let inactiveInstallation = Problem(401, "Unauthorized", "The installation is not active.")
  static let usedChallenge = Problem(409, "Conflict", "The challenge has already been used.")
  static let usedChallengeOrToken = Problem(
    409, "Conflict", "The challenge or DeviceCheck token has already been used.")
}

extension JSON {
  /// Throws 422 unless the field is text of at most `maximum` characters.
  func string(_ key: String, maximum: Int) throws -> String {
    guard let value = self[key]?.string, value.characterCount <= maximum else { throw Problem.invalidBody }
    return value
  }
}
