import CloudflareWorkers

/// Rotation and revocation of the relay credential that the user's Worker sends (ADR-0007).
enum RelayCredentials {
  /// Per account, including the one from enrollment.
  static let maximumPerHour: Int64 = 10

  /// `POST /v1/relay-credentials/rotate`
  static func rotate(_ request: Request, _ env: Env) async throws -> Response {
    let session = try await Session.require(request, env)
    let proof = try InstallationProof(request.json())
    let now = JavaScript.now()
    let challenge = try await proof.verify(
      .relayCredential, session, message: InstallationKey.relayCredentialMessage, now: now, env)
    // Revocation needs only a session and has its own limit, so a leaked session cannot exhaust this one.
    try await enforceRateLimit(
      env, "INSTALLATION_RATE_LIMITER", key: "relay-credential-rotate:\(session.installationID)")

    let secret = try await BearerToken(.relay)
    let database = try env.d1(.main)
    let id: String?
    do {
      id = try await replace(with: secret.hash, session, challenge, now: now, database)
    } catch where isUniqueViolation(error, "used_challenges.nonce") {
      throw Problem.usedChallenge
    }
    guard let id else {
      // If the installation is still active, the hourly limit was reached.
      guard try await Installations(database: database).active(session.installationID) != nil else {
        throw Problem.inactiveInstallation
      }
      throw Problem(429, "Too Many Requests", headers: [.retryAfter: "3600"])
    }
    return .json(["relay_credential_id": .string(id), "relay_secret": .string(secret.text)], 201)
  }

  /// `DELETE /v1/relay-credentials/{id}`
  static func revoke(_ id: String, _ request: Request, _ env: Env) async throws -> Response {
    let session = try await Session.require(request, env)
    guard id.isUUID else { throw Problem.invalidBody }
    try await enforceRateLimit(
      env, "INSTALLATION_RATE_LIMITER", key: "relay-credential-revoke:\(session.installationID)")
    let result = try await env.d1(.main).run(SQLStatement(
      rawSQL: """
      UPDATE relay_credentials SET revoked_at = ?3
      WHERE id = ?1 AND account_id = ?2 AND revoked_at IS NULL RETURNING id
      """, [.text(id), .text(session.accountID), .integer(JavaScript.now())]))
    guard !result.rows.isEmpty else { throw Problem(404, "Not Found") }
    return Response(status: .noContent)
  }

  /// Consumes the challenge, revokes every credential of the account, and creates one, in one
  /// transaction. Returns nil without revoking any if the installation is inactive or the limit reached.
  private static func replace(
    with hash: BearerToken.Hash, _ session: Session, _ challenge: Challenge.Consumed, now: Int64,
    _ database: D1Database
  ) async throws -> String? {
    // Both statements have the same condition, so the account never loses its only credential.
    let isAllowed = """
      EXISTS (
        SELECT 1 FROM installations
        INNER JOIN notification_accounts ON notification_accounts.id = installations.account_id
        WHERE installations.id = ?2 AND installations.account_id = ?1
          AND installations.revoked_at IS NULL AND notification_accounts.state = 'active')
      AND (SELECT count(*) FROM relay_credentials WHERE account_id = ?1 AND created_at > ?3) < ?4
      """
    let bindings: [SQLValue] = [
      .text(session.accountID),
      .text(session.installationID),
      .integer(now - 60 * 60 * 1000),
      .integer(maximumPerHour),
    ]
    let results = try await database.batch([
      Installations.consume(challenge),
      SQLStatement(
        rawSQL: "UPDATE relay_credentials SET revoked_at = ?5 WHERE account_id = ?1 AND revoked_at IS NULL AND \(isAllowed)",
        bindings + [.integer(now)]),
      SQLStatement(
        rawSQL: """
        INSERT INTO relay_credentials (id, account_id, secret_hash, created_at)
        SELECT ?5, ?1, ?6, ?7 WHERE \(isAllowed) RETURNING id
        """, bindings + [.text(JavaScript.randomUUID()), .text(hash.text), .integer(now)]),
    ])
    return try results[2].rows.first?.required("id")
  }
}
