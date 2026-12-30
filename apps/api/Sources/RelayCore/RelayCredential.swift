import CloudflareWorkers

/// The credential of a valid `Authorization: Bearer tsr_…`. It alone determines the account (ADR-0001).
struct RelayCredential {
  let id, accountID: String

  /// Throws 401 without a valid credential. Call it before reading the body.
  static func require(_ request: Request, _ env: Env, _ context: ExecutionContext, requestID: String) async throws
    -> RelayCredential
  {
    try await enforceRateLimit(env, "AUTH_RATE_LIMITER", key: ClientAddress.authenticationKey(request.headers))
    let token = (request.headers[.authorization] ?? "").after("Bearer ")
    let now = JavaScript.now()
    guard let token, token.after("tsr_")?.matches(43...43, isBase64URL) == true,
      let credential = try await find(BearerToken.Hash(of: token), now: now, env)
    else { throw Problem.missingCredentials }
    try context.waitUntil {
      do {
        try await credential.recordUse(now: now, env)
      } catch {
        Log.text(.error, ["event": "relay_credential_mark_used_failed", "request_id": .string(requestID)])
      }
    }
    return credential
  }

  /// Requires an active installation too, because without one nobody could revoke the credential.
  private static func find(_ hash: BearerToken.Hash, now: Int64, _ env: Env) async throws -> RelayCredential? {
    let result = try await env.d1(.main).run(SQLStatement(
      rawSQL: """
      SELECT c.id, c.account_id FROM relay_credentials c
      INNER JOIN notification_accounts n ON n.id = c.account_id
      WHERE c.secret_hash = ?1 AND c.revoked_at IS NULL AND (c.expires_at IS NULL OR c.expires_at > ?2)
        AND n.state = 'active' AND EXISTS (
          SELECT 1 FROM installations i WHERE i.account_id = c.account_id AND i.revoked_at IS NULL)
      LIMIT 1
      """, [.text(hash.text), .integer(now)]))
    guard let row = result.rows.first else { return nil }
    return RelayCredential(id: try row.required("id"), accountID: try row.required("account_id"))
  }

  /// Whether a credential that was valid before still is.
  static func isActive(_ id: String, accountID: String, now: Int64, _ database: D1Database) async throws -> Bool {
    let result = try await database.run(SQLStatement(
      rawSQL: """
      SELECT c.id FROM relay_credentials c
      INNER JOIN notification_accounts n ON n.id = c.account_id
      WHERE c.id = ?1 AND c.account_id = ?2 AND c.revoked_at IS NULL AND (c.expires_at IS NULL OR c.expires_at > ?3)
        AND n.state = 'active' AND EXISTS (
          SELECT 1 FROM installations i WHERE i.account_id = c.account_id AND i.revoked_at IS NULL)
      LIMIT 1
      """, [.text(id), .text(accountID), .integer(now)]))
    return !result.rows.isEmpty
  }

  /// At most once an hour, to save writes.
  private func recordUse(now: Int64, _ env: Env) async throws {
    try await env.d1(.main).run(SQLStatement(
      rawSQL: """
      UPDATE relay_credentials SET last_used_at = ?3
      WHERE id = ?1 AND account_id = ?2 AND revoked_at IS NULL
        AND (last_used_at IS NULL OR last_used_at < ?3 - 3600000)
      """, [.text(id), .text(accountID), .integer(now)]))
  }
}
