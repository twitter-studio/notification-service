import { env } from "cloudflare:workers";
import { hashBearerToken } from "../../src/security/bearer";

// Rows that tests prepare or read in D1 directly, where no request of the relay does it.

const first = <Row>(sql: string, ...values: unknown[]) =>
  env.DB.prepare(sql)
    .bind(...values)
    .first<Row>();

/** The stored session of a token, whatever its state, or null. */
export async function sessionOf(token: string) {
  return first<{ accountId: string; installationId: string }>(
    "SELECT account_id AS accountId, installation_id AS installationId FROM sessions WHERE token_hash = ?1",
    await hashBearerToken(token),
  );
}

/** The stored relay credential of a secret unless it is revoked, or null. */
export async function credentialOf(secret: string | undefined) {
  return first<{ id: string; accountId: string }>(
    `SELECT id, account_id AS accountId FROM relay_credentials
     WHERE secret_hash = ?1 AND revoked_at IS NULL`,
    await hashBearerToken(secret ?? ""),
  );
}

/** The devices of an account that are active and verified. */
export async function verifiedActiveDeviceIds(accountId: string) {
  const { results } = await env.DB.prepare(
    `SELECT d.id FROM devices d JOIN installations i ON i.id = d.installation_id
     WHERE i.account_id = ?1 AND d.state = 'active' AND d.verified_at IS NOT NULL`,
  )
    .bind(accountId)
    .all<{ id: string }>();
  return results.map(({ id }) => id);
}

/** No request revokes an installation, so tests set the time themselves. */
export const revokeInstallation = (installationId: string) =>
  env.DB.prepare("UPDATE installations SET revoked_at = ?2 WHERE id = ?1")
    .bind(installationId, Date.now())
    .run();

/** An event that another request began at `time` and has not finished. */
export const beginEvent = (accountId: string, eventKey: string, time = Date.now()) =>
  env.DB.prepare(
    `INSERT INTO delivery_dedup (account_id, event_key, state, lease_id, accepted_at, updated_at)
     VALUES (?1, ?2, 'processing', ?3, ?4, ?4)`,
  )
    .bind(accountId, eventKey, crypto.randomUUID(), time)
    .run();

/** What deleting an account leaves in D1, for a test that must delete in the middle of a request. */
export async function deleteAccountRows(accountId: string, installationId: string) {
  const of = (sql: string, id = accountId) => env.DB.prepare(sql).bind(id);
  await env.DB.batch([
    of(
      "DELETE FROM device_verifications WHERE device_id IN (SELECT id FROM devices WHERE installation_id = ?1)",
      installationId,
    ),
    of("DELETE FROM devices WHERE installation_id = ?1", installationId),
    of("DELETE FROM installation_attestations WHERE installation_id = ?1", installationId),
    of("DELETE FROM sessions WHERE account_id = ?1"),
    of("DELETE FROM relay_credentials WHERE account_id = ?1"),
    of("DELETE FROM delivery_dedup WHERE account_id = ?1"),
    of("DELETE FROM relay_usage WHERE account_id = ?1"),
    of("DELETE FROM installations WHERE account_id = ?1"),
    env.DB.prepare(
      "UPDATE notification_accounts SET state = 'deleted', deleted_at = ?2 WHERE id = ?1",
    ).bind(accountId, Date.now()),
  ]);
}

/** A device that is registered and verified, with a token that tests seal themselves. */
export async function insertVerifiedDevice(device: {
  installationId: string;
  ciphertext: string;
  fingerprint: string;
  apnsEnvironment: "sandbox" | "production";
  topic: string;
}) {
  const id = crypto.randomUUID();
  await env.DB.prepare(
    `INSERT INTO devices (id, installation_id, apns_token_ciphertext, token_fingerprint,
       apns_environment, topic, state, verified_at, updated_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'active', ?7, ?7)`,
  )
    .bind(
      id,
      device.installationId,
      device.ciphertext,
      device.fingerprint,
      device.apnsEnvironment,
      device.topic,
      Date.now(),
    )
    .run();
  return id;
}
