import { and, eq, exists, gt, isNull, lt, or } from "drizzle-orm";
import type { Db } from "./db";
import type { ConsumedChallenge } from "./enroll";
import { installations, notificationAccounts, relayCredentials } from "./schema";
import type { BearerTokenHash } from "./types";

export type ActiveRelayCredential = { id: string; accountId: string };

/** Minimum interval between last-use writes to avoid writing to D1 on every relay request. */
export const LAST_USED_RESOLUTION_MS = 60 * 60 * 1000;

/**
 * Store only the relay credential hash. The caller displays the plaintext secret once (AUTH-002).
 */
export async function createRelayCredential(
  db: Db,
  input: { accountId: string; secretHash: BearerTokenHash; expiresAt?: Date },
): Promise<string> {
  const id = crypto.randomUUID();
  await db.insert(relayCredentials).values({
    id,
    accountId: input.accountId,
    secretHash: input.secretHash,
    expiresAt: input.expiresAt ?? null,
  });
  return id;
}

/**
 * Look up an unrevoked, unexpired credential by hash. Require an active account with an unrevoked
 * installation. This lookup alone identifies the destination account. After installation
 * revocation the owner can no longer revoke credentials, so reject them.
 */
export async function findActiveRelayCredential(
  db: Db,
  secretHash: string,
  now = new Date(),
): Promise<ActiveRelayCredential | undefined> {
  const rows = await db
    .select({ id: relayCredentials.id, accountId: relayCredentials.accountId })
    .from(relayCredentials)
    .innerJoin(notificationAccounts, eq(relayCredentials.accountId, notificationAccounts.id))
    .where(
      and(
        eq(relayCredentials.secretHash, secretHash),
        isNull(relayCredentials.revokedAt),
        or(isNull(relayCredentials.expiresAt), gt(relayCredentials.expiresAt, now)),
        eq(notificationAccounts.state, "active"),
        exists(
          db
            .select({ id: installations.id })
            .from(installations)
            .where(
              and(
                eq(installations.accountId, relayCredentials.accountId),
                isNull(installations.revokedAt),
              ),
            ),
        ),
      ),
    )
    .limit(1);
  return rows[0];
}

/**
 * Hourly credential issuance limit per account, including enrollment. Retained rows allow exact
 * counting in the database.
 */
export const MAX_RELAY_CREDENTIALS_PER_HOUR = 10;

export type RelayCredentialRotation =
  | { kind: "rotated"; credentialId: string }
  /**
   * The installation is inactive or belongs to another account, or the hourly issuance limit was
   * reached. No data changed.
   */
  | { kind: "rejected" };

/**
 * Rotate credentials in one batch. Record the challenge as used (UNIQUE rejects reuse), revoke all
 * active credentials on the account, and insert the replacement. The caller must first verify the
 * device key signature.
 */
export async function rotateRelayCredential(
  db: Db,
  input: {
    accountId: string;
    installationId: string;
    challenge: ConsumedChallenge;
    secretHash: BearerTokenHash;
  },
  now = new Date(),
): Promise<RelayCredentialRotation> {
  const id = crypto.randomUUID();
  // Apply identical conditions to revocation and issuance. If the account or installation becomes
  // inactive or hits the limit between signature verification and the batch, preserve the old
  // credential so the account retains access.
  const allowed = `EXISTS (
      SELECT 1 FROM installations
      INNER JOIN notification_accounts ON notification_accounts.id = installations.account_id
      WHERE installations.id = ?2 AND installations.account_id = ?1
        AND installations.revoked_at IS NULL AND notification_accounts.state = 'active')
    AND (SELECT count(*) FROM relay_credentials WHERE account_id = ?1 AND created_at > ?3) < ?4`;
  const since = now.getTime() - 60 * 60 * 1000;
  const [, , created] = await db.$client.batch<{ id: string }>([
    db.$client
      .prepare("INSERT INTO used_challenges (nonce, expires_at) VALUES (?1, ?2)")
      .bind(input.challenge.nonce, input.challenge.expiresAt.getTime()),
    db.$client
      .prepare(`
        UPDATE relay_credentials SET revoked_at = ?5
        WHERE account_id = ?1 AND revoked_at IS NULL AND ${allowed}`)
      .bind(
        input.accountId,
        input.installationId,
        since,
        MAX_RELAY_CREDENTIALS_PER_HOUR,
        now.getTime(),
      ),
    db.$client
      .prepare(`
        INSERT INTO relay_credentials (id, account_id, secret_hash, created_at)
        SELECT ?5, ?1, ?6, ?7 WHERE ${allowed}
        RETURNING id`)
      .bind(
        input.accountId,
        input.installationId,
        since,
        MAX_RELAY_CREDENTIALS_PER_HOUR,
        id,
        input.secretHash,
        now.getTime(),
      ),
  ]);
  const credentialId = created?.results[0]?.id;
  return credentialId === undefined ? { kind: "rejected" } : { kind: "rotated", credentialId };
}

/**
 * Delete up to `limit` credentials revoked before `before` and return the count for scheduled
 * cleanup.
 */
export async function deleteRevokedRelayCredentials(
  db: Db,
  before: Date,
  limit = 500,
): Promise<number> {
  const result = await db.$client
    .prepare(
      "DELETE FROM relay_credentials WHERE rowid IN (SELECT rowid FROM relay_credentials WHERE revoked_at < ?1 LIMIT ?2)",
    )
    .bind(before.getTime(), limit)
    .run();
  return result.meta.changes;
}

/** Revoke an account credential. Return false for foreign or already revoked credentials. */
export async function revokeRelayCredential(
  db: Db,
  input: { accountId: string; credentialId: string },
  now = new Date(),
): Promise<boolean> {
  const rows = await db
    .update(relayCredentials)
    .set({ revokedAt: now })
    .where(
      and(
        eq(relayCredentials.id, input.credentialId),
        eq(relayCredentials.accountId, input.accountId),
        isNull(relayCredentials.revokedAt),
      ),
    )
    .returning({ id: relayCredentials.id });
  return rows.length > 0;
}

/**
 * Record last use only for this account's unrevoked credentials and only after
 * `LAST_USED_RESOLUTION_MS` has elapsed.
 */
export async function markRelayCredentialUsed(
  db: Db,
  input: { accountId: string; credentialId: string },
  now = new Date(),
): Promise<void> {
  await db
    .update(relayCredentials)
    .set({ lastUsedAt: now })
    .where(
      and(
        eq(relayCredentials.id, input.credentialId),
        eq(relayCredentials.accountId, input.accountId),
        isNull(relayCredentials.revokedAt),
        or(
          isNull(relayCredentials.lastUsedAt),
          lt(relayCredentials.lastUsedAt, new Date(now.getTime() - LAST_USED_RESOLUTION_MS)),
        ),
      ),
    );
}

/**
 * Recheck revocation and expiry of the credential used at acceptance within the account before
 * retrying.
 */
export async function isRelayCredentialActive(
  db: Db,
  input: { accountId: string; credentialId: string },
  now = new Date(),
): Promise<boolean> {
  const rows = await db
    .select({ id: relayCredentials.id })
    .from(relayCredentials)
    .innerJoin(notificationAccounts, eq(notificationAccounts.id, relayCredentials.accountId))
    .where(
      and(
        eq(relayCredentials.accountId, input.accountId),
        eq(relayCredentials.id, input.credentialId),
        isNull(relayCredentials.revokedAt),
        or(isNull(relayCredentials.expiresAt), gt(relayCredentials.expiresAt, now)),
        eq(notificationAccounts.state, "active"),
        exists(
          db
            .select({ id: installations.id })
            .from(installations)
            .where(
              and(eq(installations.accountId, input.accountId), isNull(installations.revokedAt)),
            ),
        ),
      ),
    )
    .limit(1);
  return rows.length !== 0;
}

/** Retrieve credential metadata for the account's settings without selecting secrets or hashes. */
export async function findCurrentRelayCredential(db: Db, accountId: string, now = new Date()) {
  const rows = await db
    .select({ id: relayCredentials.id, expiresAt: relayCredentials.expiresAt })
    .from(relayCredentials)
    .where(
      and(
        eq(relayCredentials.accountId, accountId),
        isNull(relayCredentials.revokedAt),
        or(isNull(relayCredentials.expiresAt), gt(relayCredentials.expiresAt, now)),
      ),
    )
    .limit(1);
  return rows[0];
}
