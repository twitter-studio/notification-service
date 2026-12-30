import CloudflareWorkers

/// Settings and deletion of the caller's own account (ADR-0012).
enum Account {
  /// `GET /v1/settings`
  static func settings(for request: Request, _ env: Env) async throws -> Response {
    let session = try await Session.require(request, env)
    let results = try await env.d1(.main).batch([
      Device.statement(for: session),
      """
      SELECT id, expires_at FROM relay_credentials
      WHERE account_id = \(session.accountID) AND revoked_at IS NULL
        AND (expires_at IS NULL OR expires_at > \(JavaScript.now())) LIMIT 1
      """,
    ])
    let device = try Device(results[0])
    var credential = JSON.null
    if let row = results[1].rows.first {
      let expiresAt = try row.integer("expires_at")
      credential = [
        "id": .string(try row.required("id")),
        "expires_at": try expiresAt.map { .string(try JavaScript.isoString($0)) } ?? .null,
      ]
    }
    return .json(["device": device?.json ?? .null, "relay_credential": credential])
  }

  /// `DELETE /v1/account`, with a signature that no other operation accepts.
  static func delete(_ request: Request, _ env: Env) async throws -> Response {
    let session = try await Session.require(request, env)
    let proof = try InstallationProof(request.json())
    let now = JavaScript.now()
    let challenge = try await proof.verify(
      .deleteAccount, session, message: InstallationKey.deleteAccountMessage, now: now, env)
    try await enforceRateLimit(env, "INSTALLATION_RATE_LIMITER", key: "account-delete:\(session.installationID)")
    do {
      guard try await delete(session, challenge, now: now, env.d1(.main)) else {
        throw Problem.inactiveInstallation
      }
    } catch where isUniqueViolation(error, "used_challenges.nonce") {
      throw Problem.usedChallenge
    }
    return Response(status: .noContent)
  }

  /// What belongs to the account, children before parents, because foreign keys do not cascade (ADR-0004).
  /// Add a condition with `AND`.
  static func deleteChildren(of accountID: String) -> [SQLStatement] {
    let installations: SQLStatement = "SELECT id FROM installations WHERE account_id = \(accountID)"
    return [
      "DELETE FROM delivery_dedup WHERE account_id = \(accountID)",
      "DELETE FROM relay_usage WHERE account_id = \(accountID)",
      """
      DELETE FROM device_verifications
      WHERE device_id IN (SELECT id FROM devices WHERE installation_id IN (\(installations)))
      """,
      "DELETE FROM devices WHERE installation_id IN (\(installations))",
      "DELETE FROM relay_credentials WHERE account_id = \(accountID)",
      "DELETE FROM sessions WHERE account_id = \(accountID)",
      "DELETE FROM installation_attestations WHERE installation_id IN (\(installations))",
      "DELETE FROM installations WHERE account_id = \(accountID)",
    ]
  }

  /// Consumes the challenge, checks the installation again, and removes the secrets in one transaction.
  /// Keeps the account row, marked as deleted.
  private static func delete(
    _ session: Session, _ challenge: Challenge.Consumed, now: Int64, _ database: D1Database
  ) async throws -> Bool {
    // Marking the account first keeps a revoked installation from removing anything.
    let statements: [SQLStatement] = [
      Installations.consume(challenge),
      """
      UPDATE notification_accounts SET state = 'deleted', deleted_at = \(now)
      WHERE id = \(session.accountID) AND state = 'active' AND EXISTS (
        SELECT 1 FROM installations
        WHERE id = \(session.installationID) AND account_id = \(session.accountID) AND revoked_at IS NULL)
      RETURNING id
      """,
    ] + deleteChildren(of: session.accountID).map { sql in
      "\(sql) AND EXISTS (SELECT 1 FROM notification_accounts WHERE id = \(session.accountID) AND state = 'deleted')"
    }
    return try await !database.batch(statements)[1].rows.isEmpty
  }
}
