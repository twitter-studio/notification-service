import { env } from "cloudflare:workers";
import {
  type ApnsEnvironment,
  type BearerTokenHash,
  createDb,
  createDeviceVerification,
  type Db,
  type DeviceRegistrationResult,
  type DeviceTokenCiphertext,
  type DeviceTokenFingerprint,
  enrollInstallation,
  markDeviceVerified,
  type NewSession,
  registerDeviceToken,
} from "@notification-service/db";

/**
 * Use unique values per test because the D1 database retains IDs, hashes, and tokens between
 * tests.
 */
export function unique(prefix: string): string {
  return `${prefix}-${crypto.randomUUID()}`;
}

/** Unique per-test token hash satisfying the database CHECK (43 Base64URL characters). */
export function testHash(): BearerTokenHash {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "") as BearerTokenHash;
}

export function testDb(): Db {
  return createDb(env.DB);
}

export type Owner = { accountId: string; installationId: string };

export const TOPIC = "com.twitter-studio.Tweetbox";

/** Record this challenge as used for signing. Database tests skip signature verification. */
export function consumedChallenge() {
  return { nonce: unique("nonce"), expiresAt: new Date(Date.now() + 5 * 60 * 1000) };
}

export function testSession(now = new Date()): NewSession {
  return { tokenHash: testHash(), expiresAt: new Date(now.getTime() + 60 * 60 * 1000) };
}

export async function newAccount(db = testDb(), now = new Date()) {
  return enrollInstallation(
    db,
    {
      publicKey: unique("public-key"),
      relaySecretHash: testHash(),
      challenge: consumedChallenge(),
      session: testSession(now),
    },
    now,
  );
}

/**
 * Test fingerprints and ciphertext satisfy the database CHECK constraints. See test/security for
 * real encryption tests.
 */
export function fingerprintOf(token: string): DeviceTokenFingerprint {
  return `f1.fingerprint-of-${token}` as DeviceTokenFingerprint;
}

export function ciphertextOf(token: string): DeviceTokenCiphertext {
  return `v1.test.ciphertext-of-${token}` as DeviceTokenCiphertext;
}

export async function registerToken(
  db: Db,
  owner: Owner,
  token: string,
  apnsEnvironment: ApnsEnvironment = "sandbox",
  topic = TOPIC,
): Promise<DeviceRegistrationResult> {
  return registerDeviceToken(db, {
    accountId: owner.accountId,
    installationId: owner.installationId,
    apnsTokenCiphertext: ciphertextOf(token),
    tokenFingerprint: fingerprintOf(token),
    apnsEnvironment,
    topic,
    challenge: consumedChallenge(),
  });
}

/**
 * Simulate a code sent to the current token and return its hash, or undefined if the record could
 * not be written. These database tests read the token from the device row. The API uses the token
 * from the request.
 */
export async function issueVerification(
  db: Db,
  owner: Owner,
  deviceId: string,
  expiresAt = new Date(Date.now() + 10 * 60 * 1000),
): Promise<BearerTokenHash | undefined> {
  const row = await env.DB.prepare(
    "SELECT token_fingerprint, apns_environment, topic FROM devices WHERE id = ?",
  )
    .bind(deviceId)
    .first<{ token_fingerprint: string; apns_environment: ApnsEnvironment; topic: string }>();
  const codeHash = testHash();
  const created = await createDeviceVerification(db, {
    accountId: owner.accountId,
    deviceId,
    codeHash,
    expiresAt,
    tokenFingerprint: (row?.token_fingerprint ?? "f1.none") as DeviceTokenFingerprint,
    apnsEnvironment: row?.apns_environment ?? "sandbox",
    topic: row?.topic ?? TOPIC,
  });
  return created ? codeHash : undefined;
}

/** Write a verification record and simulate the app returning the code. Return true on success. */
export async function verifyDevice(db: Db, owner: Owner, deviceId: string): Promise<boolean> {
  const codeHash = (await issueVerification(db, owner, deviceId)) ?? testHash();
  return markDeviceVerified(db, { accountId: owner.accountId, deviceId, codeHash });
}

/** Return the registered device ID or fail the test if registration failed. */
export function deviceIdOf(result: DeviceRegistrationResult): string {
  if (result.kind !== "registered") throw new Error(`expected registered, got ${result.kind}`);
  return result.deviceId;
}

/** Register a device and verify token ownership to make it eligible for delivery. */
export async function registerVerified(db: Db, owner: Owner, token: string): Promise<string> {
  const deviceId = deviceIdOf(await registerToken(db, owner, token));
  if (!(await verifyDevice(db, owner, deviceId))) throw new Error("verifyDevice failed");
  return deviceId;
}
