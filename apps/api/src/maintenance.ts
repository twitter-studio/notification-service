import {
  ABANDONED_ACCOUNT_AFTER_MS,
  createDb,
  deleteAbandonedAccount,
  deleteAcceptedEventsBefore,
  deleteExpiredAuthRecords,
  deleteExpiredDeviceVerifications,
  deleteRevokedRelayCredentials,
  deleteStaleDevices,
  findAbandonedAccounts,
} from "@notification-service/db";
import { CLOCK_SKEW_MS } from "./security/challenge";

/**
 * Keep deduplication records longer than the user Worker's retry window. Otherwise a late retry
 * could trigger a second delivery. Reject older events at intake based on their timestamps
 * (ADR-0005, ADR-0009).
 */
export const ACCEPTED_EVENT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Daily cleanup interval from the wrangler.jsonc cron schedule. Used to calculate the maximum
 * event age.
 */
export const CLEANUP_INTERVAL_MS = 24 * 60 * 60 * 1000;

/**
 * Keep revoked relay credentials longer than the hourly rotation window so they count toward the
 * limit.
 */
export const REVOKED_RELAY_CREDENTIAL_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Briefly retain device rows invalidated by APNs. Re-registering the same installation can restore
 * them.
 */
export const INVALIDATED_DEVICE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/** Retention for unverified device rows. Active devices refresh their rows at each app launch. */
export const UNVERIFIED_DEVICE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Delete `batch` rows at a time for up to `maxBatches` per cleanup. Defer the rest until the next
 * run.
 */
export type CleanupLimits = { batch: number; maxBatches: number };

/**
 * Per-invocation D1 query budget. The Free plan allows 50 queries and counts a batch as one query.
 * Schedule separate cleanup runs in wrangler.jsonc so each fits this budget.
 */
export const QUERY_BUDGET_PER_CLEANUP = 45;

/** Batch size chosen to stay well within D1's 30-second statement limit. */
const DELETE_BATCH = 1000;

/**
 * Accepted events use one query per batch. Allow up to 45,000 rows per day, enough for 45 accounts
 * at 1,000 events each (ADR-0009).
 */
const ACCEPTED_EVENT_LIMITS: CleanupLimits = {
  batch: DELETE_BATCH,
  maxBatches: QUERY_BUDGET_PER_CLEANUP,
};

/** Challenges, sessions, credentials, and verification records use three queries per batch. */
const AUTH_RECORD_LIMITS: CleanupLimits = {
  batch: DELETE_BATCH,
  maxBatches: Math.floor(QUERY_BUDGET_PER_CLEANUP / 3),
};

/** Devices use two queries per batch, one to select rows and one to delete them. */
const STALE_DEVICE_LIMITS: CleanupLimits = {
  batch: DELETE_BATCH,
  maxBatches: Math.floor(QUERY_BUDGET_PER_CLEANUP / 2),
};

export type CleanupResult = {
  deleted: number;
  /** Reaching the limit may leave more rows. Run cron more frequently if this persists. */
  capped: boolean;
};

/** Scheduled cleanup of expired acceptance records in bounded batches. */
export async function cleanupAcceptedEvents(
  env: Env,
  scheduledTime: number,
  limits = ACCEPTED_EVENT_LIMITS,
): Promise<CleanupResult> {
  const db = createDb(env.DB);
  const cutoff = new Date(scheduledTime - ACCEPTED_EVENT_RETENTION_MS);
  let deleted = 0;
  for (let batch = 0; batch < limits.maxBatches; batch++) {
    const count = await deleteAcceptedEventsBefore(db, cutoff, limits.batch);
    deleted += count;
    if (count < limits.batch) return { deleted, capped: false };
  }
  return { deleted, capped: true };
}

/**
 * Delete expired challenge, session, and device verification records and old revoked relay
 * credentials in bounded batches. Allow for clock skew after expiry. Removing a used challenge
 * while a slower server still accepts it would allow reuse.
 */
export async function cleanupExpiredAuthRecords(
  env: Env,
  scheduledTime: number,
  limits = AUTH_RECORD_LIMITS,
): Promise<CleanupResult> {
  const db = createDb(env.DB);
  const cutoff = new Date(scheduledTime - CLOCK_SKEW_MS);
  const revokedBefore = new Date(scheduledTime - REVOKED_RELAY_CREDENTIAL_RETENTION_MS);
  let deleted = 0;
  for (let batch = 0; batch < limits.maxBatches; batch++) {
    const { challenges, sessions } = await deleteExpiredAuthRecords(db, cutoff, limits.batch);
    const credentials = await deleteRevokedRelayCredentials(db, revokedBefore, limits.batch);
    const verifications = await deleteExpiredDeviceVerifications(db, cutoff, limits.batch);
    deleted += challenges + sessions + credentials + verifications;
    // Once every table returns fewer rows than the batch size, cleanup is complete.
    if ([challenges, sessions, credentials, verifications].every((count) => count < limits.batch))
      return { deleted, capped: false };
  }
  return { deleted, capped: true };
}

/**
 * Delete stale devices in batches (ADR-0004). Include APNs-invalidated devices and unverified
 * devices with no recent updates. Retain devices paused by users.
 */
export async function cleanupStaleDevices(
  env: Env,
  scheduledTime: number,
  limits = STALE_DEVICE_LIMITS,
): Promise<CleanupResult> {
  const db = createDb(env.DB);
  const input = {
    invalidatedBefore: new Date(scheduledTime - INVALIDATED_DEVICE_RETENTION_MS),
    unverifiedBefore: new Date(scheduledTime - UNVERIFIED_DEVICE_RETENTION_MS),
  };
  let deleted = 0;
  let afterRowid = 0;
  for (let batch = 0; batch < limits.maxBatches; batch++) {
    const result = await deleteStaleDevices(db, { ...input, afterRowid }, limits.batch);
    deleted += result.deleted;
    afterRowid = result.lastRowid;
    // Count selected rows so we keep searching even if re-registration prevents deletion.
    if (result.selected < limits.batch) return { deleted, capped: false };
  }
  return { deleted, capped: true };
}

/**
 * Abandoned account cleanup uses one query per page of `pageSize` rows and one per deletion. Two
 * pages and 40 deletions take 42 queries, within the limit.
 */
export type AbandonedCleanupLimits = { pageSize: number; maxAccounts: number };

const ABANDONED_ACCOUNT_LIMITS: AbandonedCleanupLimits = { pageSize: 20, maxAccounts: 40 };

/**
 * Remove abandoned accounts on a schedule (notification-service#20, ADR-0010). Recheck eligibility
 * before removing the same data as `deleteAccount`. Record failures and continue so one account
 * cannot block the rest every day.
 */
export async function cleanupAbandonedAccounts(
  env: Env,
  scheduledTime: number,
  limits = ABANDONED_ACCOUNT_LIMITS,
): Promise<CleanupResult> {
  const db = createDb(env.DB);
  const since = new Date(scheduledTime - ABANDONED_ACCOUNT_AFTER_MS);
  const now = new Date(scheduledTime);
  let deleted = 0;
  let afterRowid = 0;
  let remaining = limits.maxAccounts;
  while (remaining > 0) {
    const pageSize = Math.min(remaining, limits.pageSize);
    const found = await findAbandonedAccounts(db, { since, afterRowid }, pageSize);
    for (const accountId of found.accountIds) {
      try {
        if (await deleteAbandonedAccount(db, { accountId, since }, now)) deleted++;
      } catch {
        // Log only aggregate failure counts. Omit account identifiers and exception details.
        console.error(
          JSON.stringify({
            event: "abandoned_account_cleanup_failed",
          }),
        );
      }
    }
    remaining -= found.accountIds.length;
    afterRowid = found.lastRowid;
    if (found.accountIds.length < pageSize) return { deleted, capped: false };
  }
  return { deleted, capped: true };
}
