import { and, eq, exists, inArray, isNull, ne } from "drizzle-orm";
import type { Db } from "./db";
import { installationsOf } from "./devices";
import {
  deliveryDedup,
  devices,
  deviceVerifications,
  installationAttestations,
  installations,
  notificationAccounts,
  relayCredentials,
  relayUsage,
  sessions,
} from "./schema";

/**
 * Revoke an installation, for example after key loss. Remove the device row to release its token
 * and revoke the account's relay credentials. A v1 account has only one installation, so the owner
 * loses the session needed for revocation (ADR-0007). Return false for another account's
 * installation or a prior revocation.
 */
export async function revokeInstallation(
  db: Db,
  input: { accountId: string; installationId: string },
  now = new Date(),
): Promise<boolean> {
  const owned = and(
    eq(installations.id, input.installationId),
    eq(installations.accountId, input.accountId),
    isNull(installations.revokedAt),
  );
  const [, , , , revoked] = await db.batch([
    db
      .delete(sessions)
      .where(
        and(
          eq(sessions.installationId, input.installationId),
          inArray(
            sessions.installationId,
            db.select({ id: installations.id }).from(installations).where(owned),
          ),
        ),
      ),
    db.delete(deviceVerifications).where(
      inArray(
        deviceVerifications.deviceId,
        db
          .select({ id: devices.id })
          .from(devices)
          .where(
            and(
              eq(devices.installationId, input.installationId),
              inArray(
                devices.installationId,
                db.select({ id: installations.id }).from(installations).where(owned),
              ),
            ),
          ),
      ),
    ),
    db
      .delete(devices)
      .where(
        and(
          eq(devices.installationId, input.installationId),
          inArray(
            devices.installationId,
            db.select({ id: installations.id }).from(installations).where(owned),
          ),
        ),
      ),
    db
      .update(relayCredentials)
      .set({ revokedAt: now })
      .where(
        and(
          eq(relayCredentials.accountId, input.accountId),
          isNull(relayCredentials.revokedAt),
          exists(db.select({ id: installations.id }).from(installations).where(owned)),
        ),
      ),
    db
      .update(installations)
      .set({ revokedAt: now })
      .where(owned)
      .returning({ id: installations.id }),
  ]);
  return revoked.length > 0;
}

/**
 * Delete an account (ADR-0001 §5). Remove secrets and device data including installations,
 * devices, relay credentials, and acceptance records. Keep the account row marked `deleted`.
 * Without cascading foreign keys, delete child rows first in one batch.
 */
export async function deleteAccount(
  db: Db,
  input: { accountId: string },
  now = new Date(),
): Promise<boolean> {
  const results = await db.batch([
    db.delete(deliveryDedup).where(eq(deliveryDedup.accountId, input.accountId)),
    db.delete(relayUsage).where(eq(relayUsage.accountId, input.accountId)),
    db.delete(deviceVerifications).where(
      inArray(
        deviceVerifications.deviceId,
        db
          .select({ id: devices.id })
          .from(devices)
          .where(inArray(devices.installationId, installationsOf(db, input.accountId))),
      ),
    ),
    db.delete(devices).where(inArray(devices.installationId, installationsOf(db, input.accountId))),
    db.delete(relayCredentials).where(eq(relayCredentials.accountId, input.accountId)),
    db.delete(sessions).where(eq(sessions.accountId, input.accountId)),
    db
      .delete(installationAttestations)
      .where(
        inArray(installationAttestations.installationId, installationsOf(db, input.accountId)),
      ),
    db.delete(installations).where(eq(installations.accountId, input.accountId)),
    db
      .update(notificationAccounts)
      .set({ state: "deleted", deletedAt: now })
      .where(
        and(
          eq(notificationAccounts.id, input.accountId),
          ne(notificationAccounts.state, "deleted"),
        ),
      )
      .returning({ id: notificationAccounts.id }),
  ]);
  return results[8].length > 0;
}

/**
 * Allow much longer than the usual interval between launches before treating an account as
 * abandoned (notification-service#20, ADR-0010).
 */
export const ABANDONED_ACCOUNT_AFTER_MS = 180 * 24 * 60 * 60 * 1000;

/**
 * A `notification_accounts` row is abandoned if the account is active and has neither installation
 * use nor qualifying relay activity since `since`. Include revocation time as installation use
 * alongside `last_used_at` to preserve the 403 response to re-enrollment with a revoked key
 * throughout retention. Relay activity requires use of an unrevoked credential and a verified,
 * eligible device. This protects users who receive notifications without opening the app. Ignore
 * leaked or stale credential use when no device can receive notifications. Count verified devices
 * invalidated by APNs until cleanup after 30 days so configuration errors or a sandbox/production
 * mix-up cannot delete users overnight.
 */
function abandoned(since: string): string {
  return `
    notification_accounts.state = 'active'
    AND NOT EXISTS (
      SELECT 1 FROM installations
      WHERE installations.account_id = notification_accounts.id
        AND (installations.last_used_at >= ${since} OR installations.revoked_at >= ${since}))
    AND NOT (
      EXISTS (
        SELECT 1 FROM relay_credentials
        WHERE relay_credentials.account_id = notification_accounts.id
          AND relay_credentials.revoked_at IS NULL AND relay_credentials.last_used_at >= ${since})
      AND EXISTS (
        SELECT 1 FROM devices
        INNER JOIN installations ON installations.id = devices.installation_id
        WHERE installations.account_id = notification_accounts.id AND installations.revoked_at IS NULL
          AND devices.state IN ('active', 'invalidated') AND devices.verified_at IS NOT NULL))`;
}

/** Find up to `limit` abandoned accounts in rowid order after `afterRowid`. */
export async function findAbandonedAccounts(
  db: Db,
  input: { since: Date; afterRowid?: number },
  limit = 100,
): Promise<{ accountIds: string[]; lastRowid: number }> {
  const afterRowid = input.afterRowid ?? 0;
  const { results } = await db.$client
    .prepare(`
      SELECT rowid, id FROM notification_accounts
      WHERE rowid > ?2 AND ${abandoned("?1")}
      ORDER BY rowid LIMIT ?3`)
    .bind(input.since.getTime(), afterRowid, limit)
    .all<{ rowid: number; id: string }>();
  const rows = results as { rowid: number; id: string }[];
  return { accountIds: rows.map((row) => row.id), lastRowid: rows.at(-1)?.rowid ?? afterRowid };
}

/**
 * Recheck for activity before deleting the same data as `deleteAccount`. In one batch, mark the
 * account `deleted` with this call's timestamp and delete child rows only if that marker was set.
 * Remove devices in every state, including paused devices and verified devices whose tokens have
 * not transferred. Return true on deletion.
 */
export async function deleteAbandonedAccount(
  db: Db,
  input: { accountId: string; since: Date },
  now = new Date(),
): Promise<boolean> {
  const marked = `EXISTS (
    SELECT 1 FROM notification_accounts WHERE id = ?1 AND state = 'deleted' AND deleted_at = ?2)`;
  const installationsOfAccount = "SELECT id FROM installations WHERE account_id = ?1";
  const devicesOfAccount = `SELECT id FROM devices WHERE installation_id IN (${installationsOfAccount})`;
  const children = [
    `DELETE FROM delivery_dedup WHERE account_id = ?1 AND ${marked}`,
    `DELETE FROM relay_usage WHERE account_id = ?1 AND ${marked}`,
    `DELETE FROM device_verifications WHERE device_id IN (${devicesOfAccount}) AND ${marked}`,
    `DELETE FROM devices WHERE installation_id IN (${installationsOfAccount}) AND ${marked}`,
    `DELETE FROM relay_credentials WHERE account_id = ?1 AND ${marked}`,
    `DELETE FROM sessions WHERE account_id = ?1 AND ${marked}`,
    `DELETE FROM installation_attestations WHERE installation_id IN (${installationsOfAccount}) AND ${marked}`,
    `DELETE FROM installations WHERE account_id = ?1 AND ${marked}`,
  ];
  const [mark] = await db.$client.batch<{ id: string }>([
    db.$client
      .prepare(`
        UPDATE notification_accounts SET state = 'deleted', deleted_at = ?3
        WHERE id = ?1 AND ${abandoned("?2")}
        RETURNING id`)
      .bind(input.accountId, input.since.getTime(), now.getTime()),
    ...children.map((sql) => db.$client.prepare(sql).bind(input.accountId, now.getTime())),
  ]);
  return (mark?.results.length ?? 0) > 0;
}

/**
 * Device-key-authorized deletion. Consume the challenge, recheck permissions, and remove secrets
 * in the same batch (ADR-0012).
 */
export async function deleteAccountFromInstallation(
  db: Db,
  input: {
    accountId: string;
    installationId: string;
    challenge: { nonce: string; expiresAt: Date };
  },
  now = new Date(),
): Promise<boolean> {
  const deletedAccount =
    "EXISTS (SELECT 1 FROM notification_accounts WHERE id = ?1 AND state = 'deleted')";
  const installationIds = "SELECT id FROM installations WHERE account_id = ?1";
  const [, marked] = await db.$client.batch<{ id: string }>([
    db.$client
      .prepare("INSERT INTO used_challenges (nonce, expires_at) VALUES (?1, ?2)")
      .bind(input.challenge.nonce, input.challenge.expiresAt.getTime()),
    db.$client
      .prepare(`
      UPDATE notification_accounts SET state = 'deleted', deleted_at = ?3
      WHERE id = ?1 AND state = 'active' AND EXISTS (
        SELECT 1 FROM installations WHERE id = ?2 AND account_id = ?1 AND revoked_at IS NULL
      ) RETURNING id`)
      .bind(input.accountId, input.installationId, now.getTime()),
    // Mark the parent deleted first so revoked installations cannot remove children. Cleaning up
    // children of an already deleted account is safe.
    ...[
      "DELETE FROM delivery_dedup WHERE account_id = ?1",
      "DELETE FROM relay_usage WHERE account_id = ?1",
      `DELETE FROM device_verifications WHERE device_id IN (SELECT id FROM devices WHERE installation_id IN (${installationIds}))`,
      `DELETE FROM devices WHERE installation_id IN (${installationIds})`,
      "DELETE FROM relay_credentials WHERE account_id = ?1",
      "DELETE FROM sessions WHERE account_id = ?1",
      `DELETE FROM installation_attestations WHERE installation_id IN (${installationIds})`,
      "DELETE FROM installations WHERE account_id = ?1",
    ].map((sql) => db.$client.prepare(`${sql} AND ${deletedAccount}`).bind(input.accountId)),
  ]);
  return (marked?.results.length ?? 0) > 0;
}
