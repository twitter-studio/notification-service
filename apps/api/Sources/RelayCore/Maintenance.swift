import CloudflareWorkers

/// The daily cleanups, one per invocation, so that each stays below the 50 D1 queries that the Free plan
/// allows. The SQL matches `packages/db/src`.
struct Maintenance {
  struct Result {
    var deleted = 0
    /// Whether rows may be left for the next run.
    var isCapped = false
  }

  /// A batch of statements counts as one query.
  private static let maximumQueries = 45
  private static let rowsPerBatch = 1000
  private static let day: Int64 = 24 * 60 * 60 * 1000

  let database: D1Database
  /// When the run was due.
  let now: Int64

  /// Keeps records longer than the user's Worker retries, or a late retry would be delivered again (ADR-0009).
  func acceptedEvents() async throws -> Result {
    var result = Result()
    for _ in 0..<Self.maximumQueries {
      // In the order of rowid, which finds old records first. The index would read newer ones for each account.
      let count = try await database.run(
        """
        DELETE FROM delivery_dedup WHERE rowid IN (
          SELECT rowid FROM delivery_dedup NOT INDEXED
          WHERE accepted_at < \(now - 7 * Self.day) LIMIT \(Self.rowsPerBatch))
        """).changes
      result.deleted += count
      if count < Self.rowsPerBatch { return result }
    }
    result.isCapped = true
    return result
  }

  /// Expired challenges, sessions, and verification codes, and old revoked relay credentials.
  func authRecords() async throws -> Result {
    // Another server whose clock is behind may still accept a challenge that just expired.
    let expired = now - Challenge.clockSkewMilliseconds
    // Longer than the hour in which revoked credentials count toward the limit on rotations.
    let revoked = now - 7 * Self.day
    func statement(_ table: SQLStatement, _ column: SQLStatement, before: Int64) -> SQLStatement {
      """
      DELETE FROM \(table) WHERE rowid IN (
        SELECT rowid FROM \(table) WHERE \(column) < \(before) LIMIT \(Self.rowsPerBatch))
      """
    }
    var result = Result()
    for _ in 0..<Self.maximumQueries / 3 {
      var counts = try await database.batch([
        statement("used_challenges", "expires_at", before: expired),
        statement("sessions", "expires_at", before: expired),
      ]).map { $0.changes }
      counts.append(try await database.run(statement("relay_credentials", "revoked_at", before: revoked)).changes)
      counts.append(try await database.run(statement("device_verifications", "expires_at", before: expired)).changes)
      result.deleted += counts.reduce(0, +)
      if counts.allSatisfy({ $0 < Self.rowsPerBatch }) { return result }
    }
    result.isCapped = true
    return result
  }

  /// Devices that APNs refused or that never proved their token, 30 days after the last change. Keeps devices
  /// that the user paused.
  func staleDevices() async throws -> Result {
    let cutoff = now - 30 * Self.day
    let stale: SQLStatement = """
      ((state = 'invalidated' AND updated_at < \(cutoff))
      OR (state = 'active' AND verified_at IS NULL AND updated_at < \(cutoff)))
      """
    var result = Result()
    var last: Int64 = 0
    for _ in 0..<Self.maximumQueries / 2 {
      // One row, unlike the TypeScript version, because reading 1,000 rows in Swift takes much more CPU time.
      let page = try await database.run(
        """
        SELECT count(*) AS count, max(position) AS last, json_group_array(id) AS ids FROM (
          SELECT rowid AS position, id FROM devices WHERE rowid > \(last) AND \(stale)
          ORDER BY rowid LIMIT \(Self.rowsPerBatch))
        """).rows
      guard let row = page.first else { throw WorkersError.unexpectedValue("devices") }
      let count = try row.requiredInteger("count")
      guard count > 0 else { return result }
      last = try row.requiredInteger("last")
      let ids = try row.required("ids")
      // Checks the condition again, because a device may have registered since.
      let selected: SQLStatement = "id IN (SELECT value FROM json_each(\(ids))) AND \(stale)"
      result.deleted += try await database.batch([
        "DELETE FROM device_verifications WHERE device_id IN (SELECT id FROM devices WHERE \(selected))",
        "DELETE FROM devices WHERE \(selected)",
      ])[1].changes
      // Not the deleted ones, because a device that registered since does not end the search.
      if count < Self.rowsPerBatch { return result }
    }
    result.isCapped = true
    return result
  }

  /// Accounts that nobody has used for 180 days (ADR-0010). Two pages and 40 deletions take 42 queries.
  func abandonedAccounts() async throws -> Result {
    let since = now - 180 * Self.day
    let pageSize = 20
    var result = Result()
    var last: Int64 = 0
    for _ in 0..<2 {
      let rows = try await database.run(
        """
        SELECT rowid, id FROM notification_accounts
        WHERE rowid > \(last) AND \(Self.isAbandoned(since: since)) ORDER BY rowid LIMIT \(pageSize)
        """).rows
      for row in rows {
        do {
          if try await deleteAccount(row.required("id"), since: since) { result.deleted += 1 }
        } catch {
          Log.text(.error, ["event": "abandoned_account_cleanup_failed"])
        }
      }
      guard rows.count == pageSize, let row = rows.last else { return result }
      last = try row.requiredInteger("rowid")
    }
    result.isCapped = true
    return result
  }

  /// An active account whose installation was neither used nor revoked since then, and that did not receive
  /// notifications either. Someone who only reads notifications never opens the app, so a used credential
  /// together with a verified device keeps the account. A leaked credential alone does not.
  private static func isAbandoned(since: Int64) -> SQLStatement {
    """
    notification_accounts.state = 'active'
    AND NOT EXISTS (
      SELECT 1 FROM installations
      WHERE installations.account_id = notification_accounts.id
        AND (installations.last_used_at >= \(since) OR installations.revoked_at >= \(since)))
    AND NOT (
      EXISTS (
        SELECT 1 FROM relay_credentials
        WHERE relay_credentials.account_id = notification_accounts.id
          AND relay_credentials.revoked_at IS NULL AND relay_credentials.last_used_at >= \(since))
      AND EXISTS (
        SELECT 1 FROM devices
        INNER JOIN installations ON installations.id = devices.installation_id
        WHERE installations.account_id = notification_accounts.id AND installations.revoked_at IS NULL
          AND devices.state IN ('active', 'invalidated') AND devices.verified_at IS NOT NULL))
    """
  }

  /// Checks again whether the account is abandoned and removes what belongs to it in one transaction. Keeps
  /// the account row, marked as deleted.
  private func deleteAccount(_ id: String, since: Int64) async throws -> Bool {
    let mark: SQLStatement = """
      UPDATE notification_accounts SET state = 'deleted', deleted_at = \(now)
      WHERE id = \(id) AND \(Self.isAbandoned(since: since)) RETURNING id
      """
    let children: [SQLStatement] = Account.deleteChildren(of: id).map { sql in
      """
      \(sql) AND EXISTS (
        SELECT 1 FROM notification_accounts WHERE id = \(id) AND state = 'deleted' AND deleted_at = \(now))
      """
    }
    return try await !database.batch([mark] + children)[0].rows.isEmpty
  }
}
