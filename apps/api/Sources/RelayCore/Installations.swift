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
    let statement: SQLStatement = """
      SELECT i.account_id, i.public_key, i.attestation_state, a.key_id, a.public_key AS attested_key, a.counter,
        a.app_id, a.environment
      FROM installations i
      LEFT JOIN installation_attestations a ON a.installation_id = i.id
      INNER JOIN notification_accounts n ON n.id = i.account_id
      WHERE i.id = \(id) AND i.revoked_at IS NULL AND n.state = 'active' LIMIT 1
      """
    guard let row = try await database.run(statement).rows.first else { return nil }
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
    let statement: SQLStatement = "SELECT id FROM installations WHERE public_key = \(publicKey) LIMIT 1"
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
    var statements: [SQLStatement] = [
      Self.consume(challenge),
      "INSERT INTO notification_accounts (id, created_at) VALUES (\(accountID), \(now))",
      """
      INSERT INTO installations (id, account_id, public_key, attestation_state, created_at, last_used_at)
      VALUES (\(installationID), \(accountID), \(publicKey), \(state), \(now), \(now))
      """,
    ]
    if case .deviceCheck(let token) = attestation { statements.insert(Self.consume(token), at: 1) }
    if case .initial(let attestation, _) = attestation {
      statements.append(
        """
        INSERT INTO installation_attestations
          (installation_id, key_id, public_key, counter, app_id, environment, receipt_ciphertext)
        VALUES (\(installationID), \(attestation.keyID), \(attestation.publicKey), 0, \(attestation.appID),
          \(attestation.environment), \(attestation.receiptCiphertext))
        """)
    }
    statements += [
      """
      INSERT INTO relay_credentials (id, account_id, secret_hash, created_at)
      VALUES (\(relayCredentialID), \(accountID), \(relaySecret.text), \(now))
      """,
      """
      INSERT INTO sessions (id, account_id, installation_id, token_hash, created_at, expires_at)
      VALUES (\(JavaScript.randomUUID()), \(accountID), \(installationID), \(session.token.hash.text),
        \(now), \(session.expiresAt))
      """,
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
    let authorize = Self.authorize(attestation, accountID: accountID, installationID: installationID)
    var statements = [Self.consume(challenge)] + authorize
    // Keep this next to the counter compare-and-swap. Only the winner of a race on the same counter may
    // create a session.
    statements.append(
      """
      INSERT INTO sessions (id, account_id, installation_id, token_hash, created_at, expires_at)
      SELECT \(id), \(accountID), \(installationID), \(session.token.hash.text), \(now), \(session.expiresAt)
      WHERE changes() = 1 RETURNING id
      """)
    switch attestation {
    case .initial, .deviceCheck:
      statements.append(
        """
        DELETE FROM sessions
        WHERE installation_id = \(installationID) AND account_id = \(accountID) AND id <> \(id)
          AND EXISTS (SELECT 1 FROM sessions WHERE id = \(id))
        """)
    case .none, .assertion, .enrolledWithDeviceCheck: break
    }
    statements += [
      """
      DELETE FROM sessions WHERE installation_id = \(installationID) AND account_id = \(accountID)
        AND EXISTS (SELECT 1 FROM sessions WHERE id = \(id)) AND id NOT IN (
          SELECT id FROM sessions WHERE installation_id = \(installationID) AND account_id = \(accountID)
          ORDER BY (id = \(id)) DESC, created_at DESC, id DESC LIMIT \(Self.maximumSessions))
      """,
      """
      UPDATE installations SET last_used_at = \(now)
      WHERE id = \(installationID) AND account_id = \(accountID) AND last_used_at < \(now) - 86400000
        AND EXISTS (SELECT 1 FROM sessions WHERE id = \(id))
      """,
    ]
    let results = try await database.batch(statements)
    return try results[authorize.count + 1].rows.first?.text("id") != nil
  }

  static func consume(_ challenge: Challenge.Consumed) -> SQLStatement {
    "INSERT INTO used_challenges (nonce, expires_at) VALUES (\(challenge.nonce), \(challenge.expiresAt))"
  }

  /// The last statement changes one row only if the session may be created.
  private static func authorize(
    _ attestation: SessionAttestation, accountID: String, installationID: String
  ) -> [SQLStatement] {
    let active: SQLStatement = """
      EXISTS (SELECT 1 FROM installations i JOIN notification_accounts a ON a.id = i.account_id
        WHERE i.id = \(installationID) AND i.account_id = \(accountID) AND i.revoked_at IS NULL AND a.state = 'active')
      """
    switch attestation {
    case .none:
      return [
        """
        UPDATE installations SET last_used_at = last_used_at
        WHERE id = \(installationID) AND account_id = \(accountID) AND attestation_state = 'pending' AND \(active)
          AND NOT EXISTS (SELECT 1 FROM installation_attestations WHERE installation_id = \(installationID))
        """
      ]
    case .deviceCheck(let token):
      return [
        consume(token),
        """
        UPDATE installations SET attestation_state = 'device_check'
        WHERE id = \(installationID) AND account_id = \(accountID)
          AND attestation_state IN ('pending', 'device_check') AND \(active)
          AND NOT EXISTS (SELECT 1 FROM installation_attestations WHERE installation_id = \(installationID))
        """,
      ]
    case .enrolledWithDeviceCheck:
      return [
        """
        UPDATE installations SET last_used_at = last_used_at
        WHERE id = \(installationID) AND account_id = \(accountID) AND attestation_state = 'device_check' AND \(active)
        """
      ]
    case .assertion(let keyID, let previousCounter, let counter):
      return [
        """
        UPDATE installation_attestations SET counter = \(counter)
        WHERE installation_id = \(installationID) AND key_id = \(keyID)
          AND counter = \(previousCounter) AND counter < \(counter) AND \(active)
        """
      ]
    case .initial(let new, let previousKeyID):
      let store: SQLStatement
      if let previousKeyID {
        store = """
          UPDATE installation_attestations
          SET key_id = \(new.keyID), public_key = \(new.publicKey), counter = 0, app_id = \(new.appID),
            environment = \(new.environment), receipt_ciphertext = \(new.receiptCiphertext)
          WHERE installation_id = \(installationID) AND key_id = \(previousKeyID) AND \(active)
          """
      } else {
        store = """
          INSERT INTO installation_attestations
            (installation_id, key_id, public_key, counter, app_id, environment, receipt_ciphertext)
          SELECT \(installationID), \(new.keyID), \(new.publicKey), 0, \(new.appID), \(new.environment),
            \(new.receiptCiphertext)
          WHERE \(active)
            AND NOT EXISTS (SELECT 1 FROM installation_attestations WHERE installation_id = \(installationID))
          ON CONFLICT(installation_id) DO NOTHING
          """
      }
      return [
        store,
        """
        UPDATE installations SET attestation_state = 'verified'
        WHERE id = \(installationID) AND account_id = \(accountID) AND changes() = 1
        """,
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
