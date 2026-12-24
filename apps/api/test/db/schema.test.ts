import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { testHash, unique } from "./helpers";

/** An account with one installation, as rows. */
async function newAccount() {
  const [accountId, installationId] = [unique("account"), unique("installation")];
  await env.DB.batch([
    env.DB.prepare("INSERT INTO notification_accounts (id) VALUES (?)").bind(accountId),
    env.DB.prepare("INSERT INTO installations (id, account_id, public_key) VALUES (?, ?, ?)").bind(
      installationId,
      accountId,
      unique("key"),
    ),
  ]);
  return { accountId, installationId };
}

describe("D1 schema", () => {
  it("includes the notification and authentication tables after migration", async () => {
    const { results } = await env.DB.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name != 'd1_migrations' ORDER BY name",
    ).all<{ name: string }>();

    expect(results.map((row) => row.name)).toEqual([
      "delivery_dedup",
      "device_verifications",
      "devices",
      "installation_attestations",
      "installations",
      "notification_accounts",
      "relay_credentials",
      "relay_usage",
      "sessions",
      "used_challenges",
    ]);
  });

  it("enforces foreign keys for references to missing accounts and installations", async () => {
    const missing = unique("missing");
    const statements = [
      env.DB.prepare(
        "INSERT INTO installations (id, account_id, public_key) VALUES (?, ?, ?)",
      ).bind(unique("installation"), missing, unique("key")),
      env.DB.prepare(
        "INSERT INTO devices (id, installation_id, apns_token_ciphertext, token_fingerprint, apns_environment, topic) VALUES (?, ?, 'v1.c', ?, 'sandbox', 't')",
      ).bind(unique("device"), missing, `f1.${unique("fingerprint")}`),
      env.DB.prepare(
        "INSERT INTO relay_credentials (id, account_id, secret_hash) VALUES (?, ?, ?)",
      ).bind(unique("credential"), missing, testHash()),
      env.DB.prepare("INSERT INTO delivery_dedup (account_id, event_key) VALUES (?, 'e')").bind(
        missing,
      ),
    ];

    for (const statement of statements) {
      await expect(statement.run()).rejects.toThrow(/FOREIGN KEY/);
    }
  });

  it("restricts account status, APNs environment, device status, and verification status to allowed values", async () => {
    const account = await newAccount();
    const insertDevice = (
      environment: string,
      state: string,
      ciphertext = "v1.c",
      fingerprint = `f1.${unique("fingerprint")}`,
    ) =>
      env.DB.prepare(
        "INSERT INTO devices (id, installation_id, apns_token_ciphertext, token_fingerprint, apns_environment, topic, state) VALUES (?, ?, ?, ?, ?, 't', ?)",
      )
        .bind(unique("device"), account.installationId, ciphertext, fingerprint, environment, state)
        .run();

    await expect(
      env.DB.prepare("UPDATE notification_accounts SET state = 'unknown' WHERE id = ?")
        .bind(account.accountId)
        .run(),
    ).rejects.toThrow(/CHECK/);
    for (const state of ["not_supported", "maybe"]) {
      await expect(
        env.DB.prepare("UPDATE installations SET attestation_state = ? WHERE id = ?")
          .bind(state, account.installationId)
          .run(),
      ).rejects.toThrow(/CHECK/);
    }
    for (const state of ["verified", "device_check", "pending"])
      await env.DB.prepare("UPDATE installations SET attestation_state = ? WHERE id = ?")
        .bind(state, account.installationId)
        .run();
    await expect(insertDevice("staging", "active")).rejects.toThrow(/CHECK/);
    await expect(insertDevice("sandbox", "paused")).rejects.toThrow(/CHECK/);
    // Reject plaintext tokens and unversioned fingerprints.
    await expect(insertDevice("sandbox", "active", "a".repeat(64))).rejects.toThrow(/CHECK/);
    await expect(insertDevice("sandbox", "active", "v1.c", "plain-fingerprint")).rejects.toThrow(
      /CHECK/,
    );
  });

  it("rejects a second relay credential with the same hash", async () => {
    const { accountId } = await newAccount();
    const hash = testHash();
    const insert = () =>
      env.DB.prepare("INSERT INTO relay_credentials (id, account_id, secret_hash) VALUES (?, ?, ?)")
        .bind(unique("credential"), accountId, hash)
        .run();
    await insert();

    await expect(insert()).rejects.toThrow(
      /UNIQUE constraint failed: relay_credentials.secret_hash/,
    );
  });

  it("rejects plaintext tokens and hashes outside the 43-character SHA-256 Base64URL format", async () => {
    const { accountId } = await newAccount();

    for (const value of [`tsr_${"A".repeat(43)}`, `${"A".repeat(42)}=`, `${"A".repeat(42)}+`]) {
      await expect(
        env.DB.prepare(
          "INSERT INTO relay_credentials (id, account_id, secret_hash) VALUES (?, ?, ?)",
        )
          .bind(unique("credential"), accountId, value)
          .run(),
        value,
      ).rejects.toThrow(/CHECK/);
    }
  });

  it("allows only processing and done states of an accepted event", async () => {
    const { accountId } = await newAccount();

    await expect(
      env.DB.prepare(
        "INSERT INTO delivery_dedup (account_id, event_key, state) VALUES (?, 'e', 'other')",
      )
        .bind(accountId)
        .run(),
    ).rejects.toThrow(/CHECK/);
  });

  it("allows only one active installation per account", async () => {
    const { accountId } = await newAccount();

    const second = env.DB.prepare(
      "INSERT INTO installations (id, account_id, public_key) VALUES (?, ?, ?)",
    ).bind(unique("installation"), accountId, unique("key"));

    await expect(second.run()).rejects.toThrow(/UNIQUE/);
  });

  it("defaults timestamps to integer Unix milliseconds", async () => {
    const before = Date.now();
    const account = unique("account");
    await env.DB.prepare("INSERT INTO notification_accounts (id) VALUES (?)").bind(account).run();

    const row = await env.DB.prepare("SELECT created_at FROM notification_accounts WHERE id = ?")
      .bind(account)
      .first<{ created_at: number }>();

    expect(Number.isInteger(row?.created_at)).toBe(true);
    expect(row?.created_at).toBeGreaterThanOrEqual(before - 1000);
    expect(row?.created_at).toBeLessThanOrEqual(Date.now() + 1000);
  });
});
