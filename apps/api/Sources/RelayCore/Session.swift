import CloudflareWorkers

/// The account and installation of a valid `Authorization: Bearer tss_…`.
struct Session {
  let id, accountID, installationID: String

  /// Throws 401 without a valid session. Call it before reading the body.
  static func require(_ request: Request, _ env: Env) async throws -> Session {
    try await enforceRateLimit(env, "AUTH_RATE_LIMITER", key: ClientAddress.authenticationKey(request.headers))
    let policy = try AppAttestPolicy(env)
    let token = (request.headers[.authorization] ?? "").after("Bearer ")
    guard let token, token.after("tss_")?.matches(43...43, isBase64URL) == true,
      let session = try await find(BearerToken.Hash(of: token), policy, env)
    else { throw Problem.missingCredentials }
    return session
  }

  /// Requires both the installation and the account to be active.
  private static func find(_ hash: BearerToken.Hash, _ policy: AppAttestPolicy, _ env: Env) async throws -> Session? {
    var sql = """
      SELECT s.id, s.account_id, s.installation_id FROM sessions s
      INNER JOIN installations i ON i.id = s.installation_id
      INNER JOIN notification_accounts n ON n.id = s.account_id
      WHERE s.token_hash = ?1 AND s.revoked_at IS NULL AND s.expires_at > ?2
        AND i.revoked_at IS NULL AND i.account_id = s.account_id AND n.state = 'active'
      """
    var bindings: [SQLValue] = [.text(hash.text), .integer(JavaScript.now())]
    if !policy.isInviteOnly {
      sql += """
         AND (i.attestation_state = 'device_check' OR (i.attestation_state = 'verified' AND EXISTS (
          SELECT 1 FROM installation_attestations a
          WHERE a.installation_id = i.id AND a.app_id = ?3 AND a.environment = ?4)))
        """
      bindings += [.text(policy.appID), .text(policy.environment)]
    }
    let statement = SQLStatement(rawSQL: sql + " LIMIT 1", bindings)
    guard let row = try await env.d1(.main).run(statement).rows.first else { return nil }
    return Session(
      id: try row.required("id"), accountID: try row.required("account_id"),
      installationID: try row.required("installation_id"))
  }
}
