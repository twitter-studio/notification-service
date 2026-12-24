import { sql } from "drizzle-orm";
import {
  check,
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";

// Store integer Unix milliseconds and let Drizzle convert them to Date. Mixing CURRENT_TIMESTAMP
// strings ("YYYY-MM-DD HH:MM:SS") with ISO 8601 strings can skew expiry checks by up to a day
// (ADR-0004). The app normally supplies timestamps. Use second precision for defaults to avoid a
// dependency on SQLite 3.42's unixepoch('subsec').
const now = sql`(CAST(strftime('%s', 'now') AS INTEGER) * 1000)`;
const timestamp = (name: string) => integer(name, { mode: "timestamp_ms" });

// Avoid ON DELETE CASCADE. Rebuilding a parent table in D1 with DROP TABLE would remove all
// children (ADR-0004). Account deletion explicitly removes children first (apps/api/Sources/RelayCore/Account.swift).

export const notificationAccounts = sqliteTable(
  "notification_accounts",
  {
    id: text("id").primaryKey(),
    state: text("state", { enum: ["active", "disabled", "deleted"] })
      .notNull()
      .default("active"),
    createdAt: timestamp("created_at").notNull().default(now),
    deletedAt: timestamp("deleted_at"),
  },
  (t) => [
    check("notification_accounts_state", sql`${t.state} IN ('active', 'disabled', 'deleted')`),
  ],
);

export const installations = sqliteTable(
  "installations",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id")
      .notNull()
      .references(() => notificationAccounts.id),
    // Enforce uniqueness to prevent re-enrollment with the same public key from creating a second
    // account.
    publicKey: text("public_key").notNull().unique(),
    // How the installation proved that it is the app (ADR-0014). `verified` means App Attest, and
    // `device_check` the weaker DeviceCheck.
    attestationState: text("attestation_state", { enum: ["pending", "verified", "device_check"] })
      .notNull()
      .default("pending"),
    createdAt: timestamp("created_at").notNull().default(now),
    revokedAt: timestamp("revoked_at"),
    // Last app use, recorded at enrollment and session renewal at most once per day to identify
    // abandoned accounts (notification-service#20).
    lastUsedAt: timestamp("last_used_at").notNull().default(now),
  },
  (t) => [
    check(
      "installations_attestation_state",
      sql`${t.attestationState} IN ('pending', 'verified', 'device_check')`,
    ),
    index("idx_installations_account").on(t.accountId),
    // v1 permits one active installation per account (ADR-0001 §2).
    uniqueIndex("installations_one_active_per_account")
      .on(t.accountId)
      .where(sql`${t.revokedAt} IS NULL`),
  ],
);

/**
 * App Attest verified key. Store the secret receipt only as ciphertext bound to the purpose and
 * key ID.
 */
export const installationAttestations = sqliteTable(
  "installation_attestations",
  {
    installationId: text("installation_id")
      .primaryKey()
      .references(() => installations.id),
    keyId: text("key_id").notNull().unique(),
    publicKey: text("public_key").notNull(),
    counter: integer("counter").notNull(),
    appId: text("app_id").notNull(),
    environment: text("environment", { enum: ["development", "production"] }).notNull(),
    receiptCiphertext: text("receipt_ciphertext").notNull(),
  },
  (t) => [
    check("attestations_counter", sql`${t.counter} BETWEEN 0 AND 4294967295`),
    check("attestations_environment", sql`${t.environment} IN ('development', 'production')`),
    check("attestations_receipt_ciphertext", sql`${t.receiptCiphertext} GLOB 'ar1.*'`),
    check(
      "attestations_key_id",
      sql`length(${t.keyId}) = 43 AND ${t.keyId} NOT GLOB '*[^A-Za-z0-9_-]*'`,
    ),
  ],
);

export const devices = sqliteTable(
  "devices",
  {
    id: text("id").primaryKey(),
    // Store one device per installation. Replace the token in the same row when it changes.
    installationId: text("installation_id")
      .notNull()
      .unique()
      .references(() => installations.id),
    apnsTokenCiphertext: text("apns_token_ciphertext").notNull(),
    tokenFingerprint: text("token_fingerprint").notNull(),
    apnsEnvironment: text("apns_environment", { enum: ["sandbox", "production"] }).notNull(),
    topic: text("topic").notNull(),
    // Distinguish user opt-out (disabled_by_user) from APNs invalidation (invalidated).
    // Re-registration preserves a user pause but reactivates an invalidated device.
    state: text("state", { enum: ["active", "disabled_by_user", "invalidated"] })
      .notNull()
      .default("active"),
    // Time when token ownership was verified. Withhold notifications until then because knowing a
    // token is insufficient. Clear this value on token change. The app proves ownership by
    // returning a code received via push (ADR-0008).
    verifiedAt: timestamp("verified_at"),
    updatedAt: timestamp("updated_at").notNull().default(now),
  },
  (t) => [
    // Require token uniqueness only for verified rows. Allow any number of unverified
    // registrations and exclude them from delivery. Earlier enforcement would let anyone with the
    // token block the legitimate device's registration or verification (ADR-0004).
    uniqueIndex("devices_verified_token")
      .on(t.tokenFingerprint, t.apnsEnvironment, t.topic)
      .where(sql`${t.verifiedAt} IS NOT NULL`),
    index("idx_devices_token").on(t.tokenFingerprint, t.apnsEnvironment, t.topic),
    check("devices_apns_environment", sql`${t.apnsEnvironment} IN ('sandbox', 'production')`),
    // Require versioned ciphertext and fingerprint formats to keep plaintext tokens out of storage
    // (ADR-0005).
    check("devices_apns_token_ciphertext", sql`${t.apnsTokenCiphertext} GLOB 'v[0-9]*.*'`),
    check("devices_token_fingerprint", sql`${t.tokenFingerprint} GLOB 'f[0-9]*.*'`),
    check("devices_state", sql`${t.state} IN ('active', 'disabled_by_user', 'invalidated')`),
  ],
);

/**
 * Verify token ownership by comparing the code returned by the app with the record for the push
 * (ADR-0008). Retain the destination fingerprint, environment, and topic to reject verification
 * after a token change. Keep one record per device and replace it on resend.
 */
export const deviceVerifications = sqliteTable(
  "device_verifications",
  {
    deviceId: text("device_id")
      .primaryKey()
      .references(() => devices.id),
    codeHash: text("code_hash").notNull(),
    tokenFingerprint: text("token_fingerprint").notNull(),
    apnsEnvironment: text("apns_environment", { enum: ["sandbox", "production"] }).notNull(),
    topic: text("topic").notNull(),
    expiresAt: timestamp("expires_at").notNull(),
    createdAt: timestamp("created_at").notNull().default(now),
  },
  (t) => [
    index("idx_device_verifications_expires").on(t.expiresAt),
    // Store only the SHA-256 hash of the code (43 Base64URL characters).
    check(
      "device_verifications_code_hash",
      sql`length(${t.codeHash}) = 43 AND ${t.codeHash} NOT GLOB '*[^A-Za-z0-9_-]*'`,
    ),
  ],
);

export const relayCredentials = sqliteTable(
  "relay_credentials",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id")
      .notNull()
      .references(() => notificationAccounts.id),
    secretHash: text("secret_hash").notNull().unique(),
    createdAt: timestamp("created_at").notNull().default(now),
    expiresAt: timestamp("expires_at"),
    revokedAt: timestamp("revoked_at"),
    lastUsedAt: timestamp("last_used_at"),
  },
  (t) => [
    index("idx_relay_credentials_account").on(t.accountId, t.createdAt),
    index("idx_relay_credentials_revoked").on(t.revokedAt),
    // Store only the SHA-256 hash (43 Base64URL characters). Reject plaintext tokens (`tsr_` plus
    // 43 characters).
    check(
      "relay_credentials_secret_hash",
      sql`length(${t.secretHash}) = 43 AND ${t.secretHash} NOT GLOB '*[^A-Za-z0-9_-]*'`,
    ),
  ],
);

export const deliveryDedup = sqliteTable(
  "delivery_dedup",
  {
    accountId: text("account_id")
      .notNull()
      .references(() => notificationAccounts.id),
    // Store a Base64URL HMAC of the sender's event_id scoped to the account with a server key. The
    // ID may include X identifiers, so avoid both raw values and unkeyed hashes that would allow
    // guessing (ADR-0009).
    eventKey: text("event_key").notNull(),
    acceptedAt: timestamp("accepted_at").notNull().default(now),
    // Track processing or done to distinguish in-flight retries from completed duplicates
    // (ADR-0009).
    state: text("state", { enum: ["processing", "done"] })
      .notNull()
      .default("processing"),
    // Last status update. A retry can take over a stalled record if the Worker stops mid-delivery.
    updatedAt: timestamp("updated_at").notNull().default(now),
    // Assign a random lease ID on each acceptance or takeover. Only the current holder may
    // complete or delete the record.
    leaseId: text("lease_id"),
  },
  (t) => [
    primaryKey({ columns: [t.accountId, t.eventKey] }),
    check("delivery_dedup_state", sql`${t.state} IN ('processing', 'done')`),
  ],
);

/**
 * Use a single row per account to track daily relay intake (ADR-0009). Reading and writing just
 * one row avoids scanning every acceptance record on each request as the account approaches its
 * limit.
 */
export const relayUsage = sqliteTable("relay_usage", {
  accountId: text("account_id")
    .primaryKey()
    .references(() => notificationAccounts.id),
  // Start of the counted day at midnight UTC. Reset the count on a new day.
  windowStart: timestamp("window_start").notNull(),
  count: integer("count").notNull(),
});

/**
 * Prevent replay of signed challenges used for enrollment or session renewal. Server-signed
 * challenges need no write at issuance, keeping anonymous calls from consuming the write quota.
 * Record only used challenges and delete them after expiry in scheduled cleanup (ADR-0006).
 * Also hold the hashes of used DeviceCheck tokens as `dc1.<hash>` (ADR-0014).
 */
export const usedChallenges = sqliteTable(
  "used_challenges",
  {
    nonce: text("nonce").primaryKey(),
    expiresAt: timestamp("expires_at").notNull(),
  },
  (t) => [index("idx_used_challenges_expires").on(t.expiresAt)],
);

/** Short-lived account bearer sessions. Store only token hashes (ADR-0006). */
export const sessions = sqliteTable(
  "sessions",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id")
      .notNull()
      .references(() => notificationAccounts.id),
    installationId: text("installation_id")
      .notNull()
      .references(() => installations.id),
    tokenHash: text("token_hash").notNull().unique(),
    createdAt: timestamp("created_at").notNull().default(now),
    expiresAt: timestamp("expires_at").notNull(),
    revokedAt: timestamp("revoked_at"),
  },
  (t) => [
    // Store only the SHA-256 hash (43 Base64URL characters). Reject plaintext tokens (`tss_` plus
    // 43 characters).
    check(
      "sessions_token_hash",
      sql`length(${t.tokenHash}) = 43 AND ${t.tokenHash} NOT GLOB '*[^A-Za-z0-9_-]*'`,
    ),
    index("idx_sessions_account").on(t.accountId),
    // Used for installation revocation and enforcing the per-installation session limit, newest
    // first.
    index("idx_sessions_installation").on(t.installationId, t.createdAt),
    index("idx_sessions_expires").on(t.expiresAt),
  ],
);
