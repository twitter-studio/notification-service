import { and, eq, inArray, isNotNull, isNull, lte } from "drizzle-orm";
import type { Db } from "./db";
import type { ConsumedChallenge } from "./enroll";
import { devices, installations, notificationAccounts } from "./schema";
import type { BearerTokenHash, DeviceTokenCiphertext, DeviceTokenFingerprint } from "./types";

export type ApnsEnvironment = "sandbox" | "production";

export type DeviceRegistration = {
  accountId: string;
  installationId: string;
  apnsTokenCiphertext: DeviceTokenCiphertext;
  tokenFingerprint: DeviceTokenFingerprint;
  apnsEnvironment: ApnsEnvironment;
  topic: string;
};

export type DeviceRegistrationResult =
  | { kind: "registered"; deviceId: string }
  /**
   * The installation belongs to another account, has been revoked, or belongs to an inactive
   * account.
   */
  | { kind: "rejected" };

export type ActiveDevice = {
  id: string;
  installationId: string;
  apnsTokenCiphertext: DeviceTokenCiphertext;
  tokenFingerprint: DeviceTokenFingerprint;
  apnsEnvironment: ApnsEnvironment;
  topic: string;
};

/** SQL for unrevoked installation IDs on an active account. Bind the account ID to ?1. */
const ACTIVE_INSTALLATIONS_OF_ACCOUNT = `
  SELECT installations.id FROM installations
  INNER JOIN notification_accounts ON notification_accounts.id = installations.account_id
  WHERE installations.account_id = ?1 AND installations.revoked_at IS NULL AND notification_accounts.state = 'active'`;

/**
 * Register the installation's APNs device token. Each installation has one row. Token changes
 * update it and reset ownership verification (`verified_at`). Preserve user pauses and reactivate
 * devices invalidated by APNs. Allow the same token on other installations without changing them
 * until verification transfers ownership (`markDeviceVerified`). Record the signed challenge first
 * in the same batch so UNIQUE prevents reuse.
 */
export async function registerDeviceToken(
  db: Db,
  input: DeviceRegistration & { challenge: ConsumedChallenge; existingTokenOnly?: boolean },
  now = new Date(),
): Promise<DeviceRegistrationResult> {
  const consume = db.$client
    .prepare("INSERT INTO used_challenges (nonce, expires_at) VALUES (?1, ?2)")
    .bind(input.challenge.nonce, input.challenge.expiresAt.getTime());
  // Check installation ownership and status in the write statement to prevent concurrent
  // revocation between validation and update.
  const upsert = db.$client
    .prepare(`
      INSERT INTO devices (id, installation_id, apns_token_ciphertext, token_fingerprint, apns_environment, topic, state, verified_at, updated_at)
      SELECT ?3, id, ?4, ?5, ?6, ?7, 'active', NULL, ?8 FROM (${ACTIVE_INSTALLATIONS_OF_ACCOUNT} AND installations.id = ?2)
      WHERE ?9 = 0 OR EXISTS (
        SELECT 1 FROM devices
        WHERE installation_id = ?2 AND token_fingerprint = ?5 AND apns_environment = ?6 AND topic = ?7
      )
      ON CONFLICT (installation_id) DO UPDATE SET
        verified_at = CASE
          WHEN devices.token_fingerprint = excluded.token_fingerprint
            AND devices.apns_environment = excluded.apns_environment
            AND devices.topic = excluded.topic
          THEN devices.verified_at ELSE NULL END,
        apns_token_ciphertext = excluded.apns_token_ciphertext,
        token_fingerprint = excluded.token_fingerprint,
        apns_environment = excluded.apns_environment,
        topic = excluded.topic,
        state = CASE devices.state WHEN 'disabled_by_user' THEN 'disabled_by_user' ELSE 'active' END,
        updated_at = excluded.updated_at
      RETURNING id`)
    .bind(
      input.accountId,
      input.installationId,
      crypto.randomUUID(),
      input.apnsTokenCiphertext,
      input.tokenFingerprint,
      input.apnsEnvironment,
      input.topic,
      now.getTime(),
      Number(input.existingTokenOnly === true),
    );
  const [, upserted] = await db.$client.batch<{ id: string }>([consume, upsert]);
  const row = upserted?.results[0];
  return row === undefined ? { kind: "rejected" } : { kind: "registered", deviceId: row.id };
}

export type InstallationDevice = {
  id: string;
  state: "active" | "disabled_by_user" | "invalidated";
  verified: boolean;
};

/**
 * Look up the device for the account's active installation. Return undefined for a foreign or
 * revoked installation.
 */
export async function findInstallationDevice(
  db: Db,
  input: { accountId: string; installationId: string },
): Promise<InstallationDevice | undefined> {
  const row = await db.$client
    .prepare(`
      SELECT id, state, verified_at FROM devices
      WHERE installation_id = ?2 AND installation_id IN (${ACTIVE_INSTALLATIONS_OF_ACCOUNT})`)
    .bind(input.accountId, input.installationId)
    .first<{ id: string; state: InstallationDevice["state"]; verified_at: number | null }>();
  return row === null
    ? undefined
    : { id: row.id, state: row.state, verified: row.verified_at !== null };
}

/**
 * Store the verification code hash with the destination token's fingerprint, environment, and
 * topic. Replace any previous code only for the current unverified token of an active installation
 * on this account. Return true only if the record was written. The caller may send the push only
 * on success.
 *
 * Bind the code to its actual destination. Copying the row's token during concurrent registration
 * could record token B while delivering the code to token A, allowing A to claim B.
 */
export async function createDeviceVerification(
  db: Db,
  input: {
    accountId: string;
    deviceId: string;
    codeHash: BearerTokenHash;
    expiresAt: Date;
    tokenFingerprint: DeviceTokenFingerprint;
    apnsEnvironment: ApnsEnvironment;
    topic: string;
  },
  now = new Date(),
): Promise<boolean> {
  const row = await db.$client
    .prepare(`
      INSERT INTO device_verifications (device_id, code_hash, token_fingerprint, apns_environment, topic, expires_at, created_at)
      SELECT devices.id, ?3, ?6, ?7, ?8, ?4, ?5 FROM devices
      WHERE devices.id = ?2 AND devices.installation_id IN (${ACTIVE_INSTALLATIONS_OF_ACCOUNT})
        AND devices.token_fingerprint = ?6 AND devices.apns_environment = ?7 AND devices.topic = ?8
        AND devices.verified_at IS NULL
      ON CONFLICT (device_id) DO UPDATE SET
        code_hash = excluded.code_hash,
        token_fingerprint = excluded.token_fingerprint,
        apns_environment = excluded.apns_environment,
        topic = excluded.topic,
        expires_at = excluded.expires_at,
        created_at = excluded.created_at
      RETURNING device_id`)
    .bind(
      input.accountId,
      input.deviceId,
      input.codeHash,
      input.expiresAt.getTime(),
      now.getTime(),
      input.tokenFingerprint,
      input.apnsEnvironment,
      input.topic,
    )
    .first<{ device_id: string }>();
  return row !== null;
}

/**
 * Check that the fingerprint, environment, and topic still match an unverified device before using
 * push quota. Skip both quota and code replacement if no push is needed.
 * `createDeviceVerification` rechecks on write.
 */
export async function deviceAwaitsVerification(
  db: Db,
  input: {
    accountId: string;
    deviceId: string;
    tokenFingerprint: DeviceTokenFingerprint;
    apnsEnvironment: ApnsEnvironment;
    topic: string;
  },
): Promise<boolean> {
  const row = await db.$client
    .prepare(`
      SELECT 1 AS awaiting FROM devices
      WHERE id = ?2 AND installation_id IN (${ACTIVE_INSTALLATIONS_OF_ACCOUNT})
        AND token_fingerprint = ?3 AND apns_environment = ?4 AND topic = ?5 AND verified_at IS NULL`)
    .bind(
      input.accountId,
      input.deviceId,
      input.tokenFingerprint,
      input.apnsEnvironment,
      input.topic,
    )
    .first<{ awaiting: number }>();
  return row !== null;
}

/** Delete up to `limit` expired verification records and return the count for scheduled cleanup. */
export async function deleteExpiredDeviceVerifications(
  db: Db,
  now: Date,
  limit = 500,
): Promise<number> {
  const result = await db.$client
    .prepare(
      "DELETE FROM device_verifications WHERE rowid IN (SELECT rowid FROM device_verifications WHERE expires_at < ?1 LIMIT ?2)",
    )
    .bind(now.getTime(), limit)
    .run();
  return result.meta.changes;
}

/**
 * Verify token ownership only for this account's active installation, with a matching unexpired
 * code hash and unchanged token fingerprint, environment, and topic. Clear verification from any
 * previous owner of the same token to transfer ownership (ADR-0004). Delete the consumed record
 * and return true on success.
 */
export async function markDeviceVerified(
  db: Db,
  input: { accountId: string; deviceId: string; codeHash: BearerTokenHash },
  now = new Date(),
): Promise<boolean> {
  // Check the verification record within the write statement. Without proof, ownership cannot
  // transfer.
  const target = `
    SELECT devices.id FROM devices
    INNER JOIN device_verifications ON device_verifications.device_id = devices.id
    WHERE devices.id = ?2 AND device_verifications.code_hash = ?3 AND device_verifications.expires_at > ?4
      AND device_verifications.token_fingerprint = devices.token_fingerprint
      AND device_verifications.apns_environment = devices.apns_environment
      AND device_verifications.topic = devices.topic
      AND devices.installation_id IN (${ACTIVE_INSTALLATIONS_OF_ACCOUNT})`;
  // Run both transfer and verification writes in one batch with identical target conditions. If
  // verification cannot succeed, leave the other rows verified.
  const release = db.$client
    .prepare(`
      UPDATE devices SET verified_at = NULL, updated_at = ?4
      WHERE id != ?2 AND verified_at IS NOT NULL
        AND (token_fingerprint, apns_environment, topic) = (SELECT token_fingerprint, apns_environment, topic FROM devices WHERE id = ?2)
        AND EXISTS (${target})`)
    .bind(input.accountId, input.deviceId, input.codeHash, now.getTime());
  const verify = db.$client
    .prepare(`
      UPDATE devices SET verified_at = ?4, updated_at = ?4
      WHERE id IN (${target})
      RETURNING id`)
    .bind(input.accountId, input.deviceId, input.codeHash, now.getTime());
  // Codes are single-use. Delete matching records even if they expired or the token changed.
  const consume = db.$client
    .prepare("DELETE FROM device_verifications WHERE device_id = ?1 AND code_hash = ?2")
    .bind(input.deviceId, input.codeHash);
  const [, verified] = await db.$client.batch<{ id: string }>([release, verify, consume]);
  return (verified?.results.length ?? 0) > 0;
}

/** Subquery for this account's installation IDs. Restrict device updates to the same account. */
export function installationsOf(db: Db, accountId: string) {
  return db
    .select({ id: installations.id })
    .from(installations)
    .where(eq(installations.accountId, accountId));
}

/** Pause notifications at the user's request. Return false for another account's device. */
export async function disableDeviceByUser(
  db: Db,
  input: { accountId: string; deviceId: string },
  now = new Date(),
): Promise<boolean> {
  const rows = await db
    .update(devices)
    .set({ state: "disabled_by_user", updatedAt: now })
    .where(
      and(
        eq(devices.id, input.deviceId),
        inArray(devices.installationId, installationsOf(db, input.accountId)),
      ),
    )
    .returning({ id: devices.id });
  return rows.length > 0;
}

/**
 * Resume user-paused notifications. Return false for a foreign device or one the user never
 * paused.
 */
export async function enableDeviceByUser(
  db: Db,
  input: { accountId: string; deviceId: string },
  now = new Date(),
): Promise<boolean> {
  const rows = await db
    .update(devices)
    .set({ state: "active", updatedAt: now })
    .where(
      and(
        eq(devices.id, input.deviceId),
        eq(devices.state, "disabled_by_user"),
        inArray(devices.installationId, installationsOf(db, input.accountId)),
      ),
    )
    .returning({ id: devices.id });
  return rows.length > 0;
}

/**
 * Disable a device after APNs invalidates the token (e.g. 410 Unregistered). Compare ciphertext,
 * fingerprint, environment, topic, and invalidation time to preserve registrations changed since
 * delivery (ADR-0011).
 */
export async function invalidateDevice(
  db: Db,
  input: {
    deviceId: string;
    tokenFingerprint: DeviceTokenFingerprint;
    apnsEnvironment: ApnsEnvironment;
    topic: string;
    registrationCiphertext: DeviceTokenCiphertext;
    invalidatedBefore: Date;
  },
  now = new Date(),
): Promise<boolean> {
  const rows = await db
    .update(devices)
    .set({ state: "invalidated", updatedAt: now })
    .where(
      and(
        eq(devices.id, input.deviceId),
        eq(devices.tokenFingerprint, input.tokenFingerprint),
        eq(devices.apnsTokenCiphertext, input.registrationCiphertext),
        lte(devices.updatedAt, input.invalidatedBefore),
        eq(devices.apnsEnvironment, input.apnsEnvironment),
        eq(devices.topic, input.topic),
        eq(devices.state, "active"),
      ),
    )
    .returning({ id: devices.id });
  return rows.length > 0;
}

/**
 * Eligible recipients are active, verified devices on unrevoked installations of active accounts.
 */
export async function listActiveDevices(db: Db, accountId: string): Promise<ActiveDevice[]> {
  const rows = await db
    .select({
      id: devices.id,
      installationId: devices.installationId,
      apnsTokenCiphertext: devices.apnsTokenCiphertext,
      tokenFingerprint: devices.tokenFingerprint,
      apnsEnvironment: devices.apnsEnvironment,
      topic: devices.topic,
    })
    .from(devices)
    .innerJoin(installations, eq(devices.installationId, installations.id))
    .innerJoin(notificationAccounts, eq(installations.accountId, notificationAccounts.id))
    .where(
      and(
        eq(notificationAccounts.id, accountId),
        eq(notificationAccounts.state, "active"),
        isNull(installations.revokedAt),
        eq(devices.state, "active"),
        isNotNull(devices.verifiedAt),
      ),
    );
  // Database CHECK constraints enforce the ciphertext and fingerprint formats (schema.ts).
  return rows.map((row) => ({
    ...row,
    apnsTokenCiphertext: row.apnsTokenCiphertext as DeviceTokenCiphertext,
    tokenFingerprint: row.tokenFingerprint as DeviceTokenFingerprint,
  }));
}

/**
 * Delete up to `limit` stale device rows and their encrypted tokens and fingerprints during
 * scheduled cleanup. Include APNs-invalidated devices last updated before `invalidatedBefore` and
 * active unverified devices last updated before `unverifiedBefore`. Failed verification pushes,
 * token transfers, or registrations without ownership can leave such rows. Active devices refresh
 * at each app launch. Preserve `disabled_by_user` rows so registration at launch cannot undo the
 * user's opt-out (ADR-0004). Delete verification records explicitly because foreign keys do not
 * cascade.
 *
 * Scan in rowid order after `afterRowid` and return the selected count and last rowid. Pass
 * `lastRowid` to the next batch to avoid rescanning active rows. Indexes on status or timestamps
 * would increase writes on every app launch.
 */
export async function deleteStaleDevices(
  db: Db,
  input: { invalidatedBefore: Date; unverifiedBefore: Date; afterRowid?: number },
  limit = 500,
): Promise<{ selected: number; deleted: number; lastRowid: number }> {
  const stale = `
    ((state = 'invalidated' AND updated_at < ?1)
    OR (state = 'active' AND verified_at IS NULL AND updated_at < ?2))`;
  const afterRowid = input.afterRowid ?? 0;
  const { results } = await db.$client
    .prepare(`SELECT rowid, id FROM devices WHERE rowid > ?4 AND ${stale} ORDER BY rowid LIMIT ?3`)
    .bind(input.invalidatedBefore.getTime(), input.unverifiedBefore.getTime(), limit, afterRowid)
    .all<{ rowid: number; id: string }>();
  const rows = results as { rowid: number; id: string }[];
  const lastRowid = rows.at(-1)?.rowid ?? afterRowid;
  if (rows.length === 0) return { selected: 0, deleted: 0, lastRowid };
  const ids = JSON.stringify(rows.map((row) => row.id));
  // Repeat the selection criteria in the delete statement to preserve devices re-registered since
  // selection.
  const [, deleted] = await db.$client.batch([
    db.$client
      .prepare(`
        DELETE FROM device_verifications WHERE device_id IN (
          SELECT id FROM devices WHERE id IN (SELECT value FROM json_each(?3)) AND ${stale})`)
      .bind(input.invalidatedBefore.getTime(), input.unverifiedBefore.getTime(), ids),
    db.$client
      .prepare(`DELETE FROM devices WHERE id IN (SELECT value FROM json_each(?3)) AND ${stale}`)
      .bind(input.invalidatedBefore.getTime(), input.unverifiedBefore.getTime(), ids),
  ]);
  return { selected: rows.length, deleted: deleted?.meta.changes ?? 0, lastRowid };
}
