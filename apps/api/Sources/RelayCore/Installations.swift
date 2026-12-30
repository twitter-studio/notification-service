import CloudflareWorkers

extension D1Database.Name {
  static let main: Self = "DB"
}

/// A new session, before it is stored.
struct NewSession {
  static let lifetimeMilliseconds: Int64 = 60 * 60 * 1000

  let token: BearerToken
  let expiresAt: Int64

  init(now: Int64) async throws {
    token = try await BearerToken(.session)
    expiresAt = now + Self.lifetimeMilliseconds
  }

  func json() throws -> JSON {
    ["token": .string(token.text), "expires_at": .string(try JavaScript.isoString(expiresAt))]
  }
}

struct ActiveInstallation {
  let accountID, publicKey: String
  let isEnrolledWithDeviceCheck: Bool
  let attestation: StoredAttestation?
}

/// Installations and their sessions in D1. The SQL matches `packages/db`.
struct Installations {
  /// Including the new one. Older sessions are removed to bound the growth of the database.
  static let maximumSessions: Int64 = 5

  let database: D1Database

  /// An installation that is not revoked, on an active account.
  func active(_ id: String) async throws -> ActiveInstallation? {
    let sql = """
      SELECT i.account_id, i.public_key, i.attestation_state, a.key_id, a.public_key AS attested_key, a.counter,
        a.app_id, a.environment
      FROM installations i
      LEFT JOIN installation_attestations a ON a.installation_id = i.id
      INNER JOIN notification_accounts n ON n.id = i.account_id
      WHERE i.id = ?1 AND i.revoked_at IS NULL AND n.state = 'active' LIMIT 1
      """
    guard let row = try await database.run(SQLStatement(rawSQL: sql, [.text(id)])).rows.first else { return nil }
    var attestation: StoredAttestation?
    if let keyID = try row.text("key_id") {
      attestation = StoredAttestation(
        keyID: keyID, publicKey: try row.required("attested_key"), appID: try row.required("app_id"),
        environment: try row.required("environment"), counter: try row.requiredInteger("counter"))
    }
    return ActiveInstallation(
      accountID: try row.required("account_id"), publicKey: try row.required("public_key"),
      isEnrolledWithDeviceCheck: try row.required("attestation_state") == "device_check", attestation: attestation)
  }

  /// `installation` is nil if the key belongs to a revoked installation or an inactive account.
  func find(publicKey: String) async throws -> (id: String, installation: ActiveInstallation?)? {
    let statement = SQLStatement(
      rawSQL: "SELECT id FROM installations WHERE public_key = ?1 LIMIT 1", [.text(publicKey)])
    let rows = try await database.run(statement).rows
    guard let id = try rows.first?.required("id") else { return nil }
    return (id, try await active(id))
  }

  struct Created {
    let accountID, installationID: String
    /// Nil if the installation already existed.
    let relayCredentialID: String?
  }

  /// Creates the account, installation, relay credential, and session in one transaction. If the same
  /// key was enrolled meanwhile, returns that installation.
  func enroll(
    publicKey: String, attestation: SessionAttestation, relaySecret: BearerToken.Hash, challenge: Challenge.Consumed,
    session: NewSession, now: Int64
  ) async throws -> Created {
    let accountID = JavaScript.randomUUID(), installationID = JavaScript.randomUUID()
    let relayCredentialID = JavaScript.randomUUID()
    let state: String
    switch attestation {
    case .initial: state = "verified"
    case .deviceCheck: state = "device_check"
    case .none: state = "pending"
    // These belong to an installation that exists.
    case .assertion, .enrolledWithDeviceCheck: throw Problem.invalidCredentials
    }
    // Record the challenge first so UNIQUE rejects a replay before creating anything.
    var statements = [
      Self.consume(challenge),
      SQLStatement(
        rawSQL: "INSERT INTO notification_accounts (id, created_at) VALUES (?1, ?2)", [.text(accountID), .integer(now)]),
      SQLStatement(
        rawSQL: """
        INSERT INTO installations (id, account_id, public_key, attestation_state, created_at, last_used_at)
        VALUES (?1, ?2, ?3, ?4, ?5, ?5)
        """,
        [
          .text(installationID),
          .text(accountID),
          .text(publicKey),
          .text(state),
          .integer(now),
        ]),
    ]
    if case .deviceCheck(let token) = attestation { statements.insert(Self.consume(token), at: 1) }
    if case .initial(let attestation, _) = attestation {
      statements.append(
        SQLStatement(
          rawSQL: """
          INSERT INTO installation_attestations
            (installation_id, key_id, public_key, counter, app_id, environment, receipt_ciphertext)
          VALUES (?1, ?2, ?3, 0, ?4, ?5, ?6)
          """,
          [
            .text(installationID),
            .text(attestation.keyID),
            .text(attestation.publicKey),
            .text(attestation.appID),
            .text(attestation.environment),
            .text(attestation.receiptCiphertext),
          ]))
    }
    statements += [
      SQLStatement(
        rawSQL: "INSERT INTO relay_credentials (id, account_id, secret_hash, created_at) VALUES (?1, ?2, ?3, ?4)",
        [.text(relayCredentialID), .text(accountID), .text(relaySecret.text), .integer(now)]),
      SQLStatement(
        rawSQL: """
        INSERT INTO sessions (id, account_id, installation_id, token_hash, created_at, expires_at)
        VALUES (?1, ?2, ?3, ?4, ?5, ?6)
        """,
        [
          .text(JavaScript.randomUUID()),
          .text(accountID),
          .text(installationID),
          .text(session.token.hash.text),
          .integer(now),
          .integer(session.expiresAt),
        ]),
    ]
    do {
      try await database.batch(statements)
    } catch where isUniqueViolation(error, "installations.public_key") {
      // Keep the original error for disabled or deleted accounts instead of returning their records.
      guard let existing = try await find(publicKey: publicKey), let installation = existing.installation else {
        throw error
      }
      return Created(accountID: installation.accountID, installationID: existing.id, relayCredentialID: nil)
    }
    return Created(accountID: accountID, installationID: installationID, relayCredentialID: relayCredentialID)
  }

  /// Records the challenge as used and creates a session in one transaction. Returns whether the
  /// installation was still active and the App Attest counter still the one that was verified.
  func createSession(
    accountID: String, installationID: String, challenge: Challenge.Consumed, session: NewSession,
    attestation: SessionAttestation, now: Int64
  ) async throws -> Bool {
    let id = JavaScript.randomUUID()
    let installation: [SQLValue] = [.text(installationID), .text(accountID)]
    let authorize = Self.authorize(attestation, installation)
    var statements = [Self.consume(challenge)] + authorize
    // Keep this next to the counter compare-and-swap. Only the winner of a race on the same counter may
    // create a session.
    statements.append(
      SQLStatement(
        rawSQL: """
        INSERT INTO sessions (id, account_id, installation_id, token_hash, created_at, expires_at)
        SELECT ?1, ?2, ?3, ?4, ?5, ?6 WHERE changes() = 1 RETURNING id
        """,
        [
          .text(id),
          .text(accountID),
          .text(installationID),
          .text(session.token.hash.text),
          .integer(now),
          .integer(session.expiresAt),
        ]))
    switch attestation {
    case .initial, .deviceCheck:
      statements.append(
        SQLStatement(
          rawSQL: """
          DELETE FROM sessions
          WHERE installation_id = ?1 AND account_id = ?2 AND id <> ?3
            AND EXISTS (SELECT 1 FROM sessions WHERE id = ?3)
          """, installation + [.text(id)]))
    case .none, .assertion, .enrolledWithDeviceCheck: break
    }
    statements += [
      SQLStatement(
        rawSQL: """
        DELETE FROM sessions WHERE installation_id = ?1 AND account_id = ?2
          AND EXISTS (SELECT 1 FROM sessions WHERE id = ?3) AND id NOT IN (
            SELECT id FROM sessions WHERE installation_id = ?1 AND account_id = ?2
            ORDER BY (id = ?3) DESC, created_at DESC, id DESC LIMIT ?4)
        """, installation + [.text(id), .integer(Self.maximumSessions)]),
      SQLStatement(
        rawSQL: """
        UPDATE installations SET last_used_at = ?3
        WHERE id = ?1 AND account_id = ?2 AND last_used_at < ?3 - 86400000
          AND EXISTS (SELECT 1 FROM sessions WHERE id = ?4)
        """, installation + [.integer(now), .text(id)]),
    ]
    let results = try await database.batch(statements)
    return try results[authorize.count + 1].rows.first?.text("id") != nil
  }

  static func consume(_ challenge: Challenge.Consumed) -> SQLStatement {
    SQLStatement(
      rawSQL: "INSERT INTO used_challenges (nonce, expires_at) VALUES (?1, ?2)",
      [.text(challenge.nonce), .integer(challenge.expiresAt)])
  }

  /// The last statement changes one row only if the session may be created.
  private static func authorize(_ attestation: SessionAttestation, _ installation: [SQLValue]) -> [SQLStatement] {
    let active = """
      EXISTS (SELECT 1 FROM installations i JOIN notification_accounts a ON a.id = i.account_id
        WHERE i.id = ?1 AND i.account_id = ?2 AND i.revoked_at IS NULL AND a.state = 'active')
      """
    switch attestation {
    case .none:
      return [
        SQLStatement(
          rawSQL: """
          UPDATE installations SET last_used_at = last_used_at
          WHERE id = ?1 AND account_id = ?2 AND attestation_state = 'pending' AND \(active)
            AND NOT EXISTS (SELECT 1 FROM installation_attestations WHERE installation_id = ?1)
          """, installation)
      ]
    case .deviceCheck(let token):
      return [
        consume(token),
        SQLStatement(
          rawSQL: """
          UPDATE installations SET attestation_state = 'device_check'
          WHERE id = ?1 AND account_id = ?2 AND attestation_state IN ('pending', 'device_check') AND \(active)
            AND NOT EXISTS (SELECT 1 FROM installation_attestations WHERE installation_id = ?1)
          """, installation),
      ]
    case .enrolledWithDeviceCheck:
      return [
        SQLStatement(
          rawSQL: """
          UPDATE installations SET last_used_at = last_used_at
          WHERE id = ?1 AND account_id = ?2 AND attestation_state = 'device_check' AND \(active)
          """, installation)
      ]
    case .assertion(let keyID, let previousCounter, let counter):
      return [
        SQLStatement(
          rawSQL: """
          UPDATE installation_attestations SET counter = ?5
          WHERE installation_id = ?1 AND key_id = ?3 AND counter = ?4 AND counter < ?5 AND \(active)
          """, installation + [.text(keyID), .integer(previousCounter), .integer(counter)])
      ]
    case .initial(let new, let previousKeyID):
      let values = installation + [
        .text(new.keyID),
        .text(new.publicKey),
        .text(new.appID),
        .text(new.environment),
        .text(new.receiptCiphertext),
      ]
      let store: SQLStatement
      if let previousKeyID {
        store = SQLStatement(
          rawSQL: """
          UPDATE installation_attestations
          SET key_id = ?3, public_key = ?4, counter = 0, app_id = ?5, environment = ?6, receipt_ciphertext = ?7
          WHERE installation_id = ?1 AND key_id = ?8 AND \(active)
          """, values + [.text(previousKeyID)])
      } else {
        store = SQLStatement(
          rawSQL: """
          INSERT INTO installation_attestations
            (installation_id, key_id, public_key, counter, app_id, environment, receipt_ciphertext)
          SELECT ?1, ?3, ?4, 0, ?5, ?6, ?7 WHERE \(active)
            AND NOT EXISTS (SELECT 1 FROM installation_attestations WHERE installation_id = ?1)
          ON CONFLICT(installation_id) DO NOTHING
          """, values)
      }
      return [
        store,
        SQLStatement(
          rawSQL: """
          UPDATE installations SET attestation_state = 'verified'
          WHERE id = ?1 AND account_id = ?2 AND changes() = 1
          """, installation),
      ]
    }
  }
}

extension SQLRow {
  func required(_ column: String) throws -> String {
    guard let value = try text(column) else { throw WorkersError.unexpectedValue(column) }
    return value
  }

  func requiredInteger(_ column: String) throws -> Int64 {
    guard let value = try integer(column) else { throw WorkersError.unexpectedValue(column) }
    return value
  }
}

/// Compares the start of the message with the columns that SQLite lists.
func isUniqueViolation(_ error: any Error, _ columns: String) -> Bool {
  guard let error = error as? WorkersError, case .javaScript(_, let message) = error,
    let rest = (message.after("D1_ERROR: ") ?? message).after("UNIQUE constraint failed: \(columns)")
  else { return false }
  return rest.isEmpty || rest.after(":") != nil
}
