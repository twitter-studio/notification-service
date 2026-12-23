import { and, eq, exists, gt, isNotNull, isNull, lte, or } from "drizzle-orm";
import type { Db } from "./db";
import {
  devices,
  installationAttestations,
  installations,
  notificationAccounts,
  relayCredentials,
} from "./schema";
import type { DeviceTokenCiphertext, DeviceTokenFingerprint } from "./types";

// The queries of the isolated fault tests (apps/api/qa), which still run the TypeScript APNs gateway that the
// relay had before it moved to Swift (ADR-0017). The relay's own queries are in apps/api/Sources.

export type ApnsEnvironment = "sandbox" | "production";

export type ActiveDevice = {
  id: string;
  installationId: string;
  apnsTokenCiphertext: DeviceTokenCiphertext;
  tokenFingerprint: DeviceTokenFingerprint;
  apnsEnvironment: ApnsEnvironment;
  topic: string;
};

/**
 * Find an unrevoked installation on an active account by ID to verify session renewal signatures.
 */
export async function findActiveInstallation(db: Db, installationId: string) {
  const rows = await db
    .select({
      accountId: installations.accountId,
      publicKey: installations.publicKey,
      attestation: installationAttestations,
    })
    .from(installations)
    .leftJoin(
      installationAttestations,
      eq(installations.id, installationAttestations.installationId),
    )
    .innerJoin(notificationAccounts, eq(installations.accountId, notificationAccounts.id))
    .where(
      and(
        eq(installations.id, installationId),
        isNull(installations.revokedAt),
        eq(notificationAccounts.state, "active"),
      ),
    )
    .limit(1);
  return rows[0];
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
