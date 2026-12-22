import CloudflareWorkers

/// Settings and deletion of the caller's own account (ADR-0012).
enum Account {
  /// `GET /v1/settings`
  static func settings(for request: Request, _ env: Env) async throws -> Response {
    let session = try await Session.require(request, env)
    let results = try await env.d1(.main).batch([
      D1Statement(
        """
        SELECT id, state, verified_at FROM devices
        WHERE installation_id = ?2 AND installation_id IN (
          SELECT installations.id FROM installations
          INNER JOIN notification_accounts ON notification_accounts.id = installations.account_id
          WHERE installations.account_id = ?1 AND installations.revoked_at IS NULL
            AND notification_accounts.state = 'active')
        """, [.text(session.accountID), .text(session.installationID)]),
      D1Statement(
        """
        SELECT id, expires_at FROM relay_credentials
        WHERE account_id = ?1 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?2) LIMIT 1
        """, [.text(session.accountID), .integer(JavaScript.now())]),
    ])
    var device = JSON.null, credential = JSON.null
    if let row = results[0].rows.first {
      device = [
        "device_id": .string(try row.required("id")),
        "state": .string(try row.required("state")),
        "verified": .bool(try row.integer("verified_at") != nil),
      ]
    }
    if let row = results[1].rows.first {
      let expiresAt = try row.integer("expires_at")
      credential = [
        "id": .string(try row.required("id")),
        "expires_at": try expiresAt.map { .string(try JavaScript.isoString($0)) } ?? .null,
      ]
    }
    return .json(["device": device, "relay_credential": credential])
  }

  /// `DELETE /v1/account`, with a signature that no other operation accepts.
  static func delete(_ request: Request, _ env: Env) async throws -> Response {
    let session = try await Session.require(request, env)
    let json = try request.json()
    let text = try json.string("challenge", maximum: 512)
    let signature = try json.string("signature", maximum: 128)

    let now = JavaScript.now()
    let challenge = try await Challenge.verify(text, .deleteAccount, now: now, env)
    let database = try env.d1(.main)
    let installation = try await Installations(database: database).active(session.installationID)
    guard let installation, installation.accountID == session.accountID else { throw invalidSignature }
    // Enrollment checked the format, so another one is a failure of the relay.
    guard let publicKey = InstallationKey.parse(installation.publicKey) else {
      throw WorkersError.unexpectedValue("public_key")
    }
    let message = InstallationKey.deleteAccountMessage(text, installationID: session.installationID)
    guard await InstallationKey.isValid(signature, for: message, publicKey: publicKey) else { throw invalidSignature }
    try await enforceRateLimit(env, "INSTALLATION_RATE_LIMITER", key: "account-delete:\(session.installationID)")
    do {
      guard try await delete(session, challenge, now: now, database) else {
        throw Problem(401, "Unauthorized", "The installation is not active.")
      }
    } catch where isUniqueViolation(error, "used_challenges.nonce") {
      throw Problem.usedChallenge
    }
    return Response(status: .noContent)
  }

  private static let invalidSignature = Problem(401, "Unauthorized", "The signature is invalid.")

  /// Consumes the challenge, checks the installation again, and removes the secrets in one transaction.
  /// Keeps the account row, marked as deleted.
  private static func delete(
    _ session: Session, _ challenge: Challenge.Consumed, now: Int64, _ database: D1Database
  ) async throws -> Bool {
    let installations = "SELECT id FROM installations WHERE account_id = ?1"
    // Children before parents, because foreign keys do not cascade (ADR-0004).
    let children = [
      "DELETE FROM delivery_dedup WHERE account_id = ?1",
      "DELETE FROM relay_usage WHERE account_id = ?1",
      """
      DELETE FROM device_verifications
      WHERE device_id IN (SELECT id FROM devices WHERE installation_id IN (\(installations)))
      """,
      "DELETE FROM devices WHERE installation_id IN (\(installations))",
      "DELETE FROM relay_credentials WHERE account_id = ?1",
      "DELETE FROM sessions WHERE account_id = ?1",
      "DELETE FROM installation_attestations WHERE installation_id IN (\(installations))",
      "DELETE FROM installations WHERE account_id = ?1",
    ]
    // Marking the account first keeps a revoked installation from removing anything.
    let statements = [
      Installations.consume(challenge),
      D1Statement(
        """
        UPDATE notification_accounts SET state = 'deleted', deleted_at = ?3
        WHERE id = ?1 AND state = 'active' AND EXISTS (
          SELECT 1 FROM installations WHERE id = ?2 AND account_id = ?1 AND revoked_at IS NULL)
        RETURNING id
        """, [.text(session.accountID), .text(session.installationID), .integer(now)]),
    ] + children.map { sql in
      D1Statement(
        "\(sql) AND EXISTS (SELECT 1 FROM notification_accounts WHERE id = ?1 AND state = 'deleted')",
        [.text(session.accountID)])
    }
    return try await !database.batch(statements)[1].rows.isEmpty
  }
}
