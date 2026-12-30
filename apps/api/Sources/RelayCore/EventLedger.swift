import CloudflareWorkers

/// Which events the relay accepted, so that a retry is not delivered twice (ADR-0009). The SQL matches
/// `packages/db/src/dedup.ts`.
struct EventLedger {
  /// A record without an update for this long is stalled, and a retry may take it over.
  static let leaseMilliseconds: Int64 = 2 * 60 * 1000
  static let maximumPerDay: Int64 = 1000
  private static let day: Int64 = 24 * 60 * 60 * 1000

  let database: D1Database
  let accountID, eventKey: String

  private var key: [SQLValue] { [.text(accountID), .text(eventKey)] }

  enum State { case new, stalled, inProgress, done }

  func state(now: Int64) async throws -> State {
    let sql = "SELECT state, updated_at FROM delivery_dedup WHERE account_id = ?1 AND event_key = ?2"
    guard let row = try await database.run(SQLStatement(rawSQL: sql, key)).rows.first else { return .new }
    if try row.required("state") == "done" { return .done }
    return try row.requiredInteger("updated_at") < now - Self.leaseMilliseconds ? .stalled : .inProgress
  }

  enum Start {
    case accepted(lease: String)
    case inProgress, done
  }

  /// Accepts a new event or takes over a stalled one in a single statement, so only one of several
  /// concurrent requests succeeds. `now` is the server's time, because a sender could backdate its own.
  func begin(now: Int64) async throws -> Start {
    let lease = JavaScript.randomUUID()
    let taken = try await database.run(SQLStatement(
      rawSQL: """
      INSERT INTO delivery_dedup (account_id, event_key, accepted_at, state, updated_at, lease_id)
      VALUES (?1, ?2, ?3, 'processing', ?3, ?5)
      ON CONFLICT (account_id, event_key) DO UPDATE SET
        updated_at = excluded.updated_at, lease_id = excluded.lease_id
        WHERE delivery_dedup.state = 'processing' AND delivery_dedup.updated_at < ?4
      RETURNING lease_id
      """, key + [.integer(now), .integer(now - Self.leaseMilliseconds), .text(lease)]))
    if !taken.rows.isEmpty { return .accepted(lease: lease) }
    // A failed delivery may have removed the record since, so ask for a retry then too.
    let sql = "SELECT state FROM delivery_dedup WHERE account_id = ?1 AND event_key = ?2"
    let row = try await database.run(SQLStatement(rawSQL: sql, key)).rows.first
    return try row?.required("state") == "done" ? .done : .inProgress
  }

  /// Returns false if another request took over the lease.
  func complete(lease: String) async throws -> Bool {
    let result = try await database.run(SQLStatement(
      rawSQL: """
      UPDATE delivery_dedup SET state = 'done', updated_at = ?4
      WHERE account_id = ?1 AND event_key = ?2 AND lease_id = ?3 AND state = 'processing' RETURNING event_key
      """, key + [.text(lease), .integer(JavaScript.now())]))
    return !result.rows.isEmpty
  }

  /// Removes the record after a failed delivery so that a retry is accepted. Keeps a record that another
  /// request took over or completed.
  func release(lease: String) async throws {
    try await database.run(SQLStatement(
      rawSQL: """
      DELETE FROM delivery_dedup
      WHERE account_id = ?1 AND event_key = ?2 AND lease_id = ?3 AND state = 'processing'
      """, key + [.text(lease)]))
  }

  /// Counts a notification toward the account's daily limit. Throws 429 at the limit, until midnight UTC,
  /// when the quota of D1's Free plan resets.
  static func consumeQuota(accountID: String, now: Int64, _ database: D1Database) async throws {
    let start = now - now % day
    let result = try await database.run(SQLStatement(
      rawSQL: """
      INSERT INTO relay_usage (account_id, window_start, count) VALUES (?1, ?2, 1)
      ON CONFLICT (account_id) DO UPDATE SET
        count = CASE WHEN relay_usage.window_start < ?2 THEN 1 ELSE relay_usage.count + 1 END,
        window_start = ?2
        WHERE relay_usage.window_start < ?2 OR relay_usage.count < ?3
      RETURNING count
      """, [.text(accountID), .integer(start), .integer(maximumPerDay)]))
    guard result.rows.isEmpty else { return }
    let seconds = (start + day - now + 999) / 1000
    throw Problem(429, "Too Many Requests", headers: [.retryAfter: String(seconds)])
  }
}
