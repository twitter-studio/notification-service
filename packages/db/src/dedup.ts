import { and, eq } from "drizzle-orm";
import type { Db } from "./db";
import { deliveryDedup } from "./schema";

/**
 * Treat processing records without an update for this interval as stalled and let a retry take
 * over.
 */
export const EVENT_PROCESSING_LEASE_MS = 2 * 60 * 1000;

/** Event record key. The caller hashes the sender's event_id to produce `eventKey`. */
export type EventRef = { accountId: string; eventKey: string };

export type EventStart =
  /**
   * Accepted as new or taken over from a stalled delivery. Call `completeEvent` after delivery or
   * `releaseEvent` on failure with this `leaseId`.
   */
  | { kind: "accepted"; leaseId: string }
  /** This event was already delivered. The sender is retrying. */
  | { kind: "done" }
  /** Another request is delivering this event. Ask the sender to retry after a short delay. */
  | { kind: "in_progress" };

/**
 * Accept an event only once per account to avoid duplicate delivery on retries. Supply server time
 * as `now` because using the sender's `occurred_at` would allow backdating and early removal.
 * Reject events older than retention before this point (ADR-0009). Retain records beyond the
 * sender's retry window.
 */
export async function beginEvent(db: Db, input: EventRef, now = new Date()): Promise<EventStart> {
  const leaseId = crypto.randomUUID();
  // Insert a new record or take over a stalled one in a single statement so only one concurrent
  // request succeeds.
  const taken = await db.$client
    .prepare(`
      INSERT INTO delivery_dedup (account_id, event_key, accepted_at, state, updated_at, lease_id)
      VALUES (?1, ?2, ?3, 'processing', ?3, ?5)
      ON CONFLICT (account_id, event_key) DO UPDATE SET
        updated_at = excluded.updated_at, lease_id = excluded.lease_id
        WHERE delivery_dedup.state = 'processing' AND delivery_dedup.updated_at < ?4
      RETURNING lease_id`)
    .bind(
      input.accountId,
      input.eventKey,
      now.getTime(),
      now.getTime() - EVENT_PROCESSING_LEASE_MS,
      leaseId,
    )
    .first<{ lease_id: string }>();
  if (taken !== null) return { kind: "accepted", leaseId };
  const existing = await db.$client
    .prepare("SELECT state FROM delivery_dedup WHERE account_id = ?1 AND event_key = ?2")
    .bind(input.accountId, input.eventKey)
    .first<{ state: string }>();
  // Ask the caller to retry even when a failed delivery removed the record before this read.
  return existing?.state === "done" ? { kind: "done" } : { kind: "in_progress" };
}

/**
 * Mark delivery complete so later attempts report a completed duplicate. Update only a processing
 * record with the current lease ID and return true on success. A previous request cannot change
 * the record after takeover.
 */
export async function completeEvent(
  db: Db,
  input: EventRef & { leaseId: string },
  now = new Date(),
): Promise<boolean> {
  const rows = await db
    .update(deliveryDedup)
    .set({ state: "done", updatedAt: now })
    .where(
      and(
        eq(deliveryDedup.accountId, input.accountId),
        eq(deliveryDedup.eventKey, input.eventKey),
        eq(deliveryDedup.leaseId, input.leaseId),
        eq(deliveryDedup.state, "processing"),
      ),
    )
    .returning({ eventKey: deliveryDedup.eventKey });
  return rows.length > 0;
}

/**
 * Remove the acceptance record on delivery failure. Delete only a processing record with the
 * current lease ID and return true on success. Deleting a completed record or another request's
 * lease would allow duplicate delivery.
 */
export async function releaseEvent(
  db: Db,
  input: EventRef & { leaseId: string },
): Promise<boolean> {
  const result = await db
    .delete(deliveryDedup)
    .where(
      and(
        eq(deliveryDedup.accountId, input.accountId),
        eq(deliveryDedup.eventKey, input.eventKey),
        eq(deliveryDedup.leaseId, input.leaseId),
        eq(deliveryDedup.state, "processing"),
      ),
    )
    .run();
  return result.meta.changes > 0;
}

/**
 * Read one row by primary key. A missing record is `new` and a stalled, reclaimable record is
 * `stale`. Handle completed and in-flight retries before enforcing the daily limit. `beginEvent`
 * rechecks acceptance atomically.
 */
export async function findEventState(
  db: Db,
  input: EventRef,
  now = new Date(),
): Promise<"new" | "stale" | "done" | "in_progress"> {
  const row = await db.$client
    .prepare(
      "SELECT state, updated_at FROM delivery_dedup WHERE account_id = ?1 AND event_key = ?2",
    )
    .bind(input.accountId, input.eventKey)
    .first<{ state: string; updated_at: number }>();
  if (row === null) return "new";
  if (row.state === "done") return "done";
  return row.updated_at < now.getTime() - EVENT_PROCESSING_LEASE_MS ? "stale" : "in_progress";
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** Midnight UTC, when the D1 Free plan quota resets. */
export function utcDayStart(now: Date): Date {
  return new Date(now.getTime() - (now.getTime() % DAY_MS));
}

/**
 * Increment the account's daily acceptance count, resetting at midnight UTC. At the limit, return
 * false without incrementing. A single statement reads and writes one row, preventing concurrent
 * overages. Align with D1's UTC reset to avoid allowing two days of usage within a single quota
 * period.
 */
export async function consumeDailyRelayQuota(
  db: Db,
  input: { accountId: string; limit: number },
  now = new Date(),
): Promise<boolean> {
  if (input.limit <= 0) return false;
  const row = await db.$client
    .prepare(`
      INSERT INTO relay_usage (account_id, window_start, count) VALUES (?1, ?2, 1)
      ON CONFLICT (account_id) DO UPDATE SET
        count = CASE WHEN relay_usage.window_start < ?2 THEN 1 ELSE relay_usage.count + 1 END,
        window_start = ?2
        WHERE relay_usage.window_start < ?2 OR relay_usage.count < ?3
      RETURNING count`)
    .bind(input.accountId, utcDayStart(now).getTime(), input.limit)
    .first<{ count: number }>();
  return row !== null;
}

/**
 * Delete up to `limit` records accepted before the cutoff and return the count. Scheduled cleanup
 * runs in batches so large deletions do not monopolize D1 and delay new requests.
 */
export async function deleteAcceptedEventsBefore(
  db: Db,
  cutoff: Date,
  limit = 500,
): Promise<number> {
  const result = await db.$client
    .prepare(
      // An account-ordered index scan would repeatedly read newer rows for earlier accounts.
      // Scanning by rowid roughly follows acceptance order and finds old records first.
      "DELETE FROM delivery_dedup WHERE rowid IN (SELECT rowid FROM delivery_dedup NOT INDEXED WHERE accepted_at < ?1 LIMIT ?2)",
    )
    .bind(cutoff.getTime(), limit)
    .run();
  return result.meta.changes;
}
