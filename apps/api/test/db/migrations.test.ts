import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it } from "vitest";

// Verify that data inserted using the original migration (0000) survives later migrations (design
// §9). This guards against silent data loss from table rebuilds or cascading foreign keys
// (ADR-0004). Rebuilds end with PRAGMA defer_foreign_keys = off, which clears the violation count.
// Run PRAGMA foreign_key_check afterward to detect orphaned rows. Keep the seed SQL compatible
// with 0000 regardless of later migrations.
it("preserves existing D1 rows when applying later migrations", async () => {
  const [first, attestations] = env.TEST_MIGRATIONS;
  if (!first || !attestations) throw new Error("missing baseline migrations");
  const db = env.MIGRATION_DB;
  await applyD1Migrations(db, [first]);
  await db.batch([
    db.prepare("INSERT INTO notification_accounts (id) VALUES ('account')"),
    db.prepare(
      "INSERT INTO installations (id, account_id, public_key) VALUES ('installation', 'account', 'key')",
    ),
    db.prepare(
      "INSERT INTO devices (id, installation_id, apns_token_ciphertext, token_fingerprint, apns_environment, topic, verified_at) VALUES ('device', 'installation', 'v1.c', 'f1.f', 'sandbox', 't', 1)",
    ),
    db.prepare(
      "INSERT INTO relay_credentials (id, account_id, secret_hash) VALUES ('credential', 'account', 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA')",
    ),
    db.prepare("INSERT INTO delivery_dedup (account_id, event_key) VALUES ('account', 'event')"),
  ]);

  await applyD1Migrations(db, [first, attestations]);
  await db.batch([
    db.prepare("UPDATE installations SET attestation_state = 'verified' WHERE id = 'installation'"),
    db.prepare(
      "INSERT INTO installation_attestations (installation_id, key_id, public_key, counter, app_id, environment, receipt_ciphertext) VALUES ('installation', 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', 'key', 5, 'test', 'development', 'ar1.c')",
    ),
    db.prepare(
      "INSERT INTO sessions (id, account_id, installation_id, token_hash, expires_at) VALUES ('session', 'account', 'installation', 'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB', 123)",
    ),
    db.prepare(
      "INSERT INTO installations (id, account_id, public_key, revoked_at) VALUES ('revoked', 'account', 'other', 10)",
    ),
  ]);
  const installations = () => db.prepare("SELECT * FROM installations ORDER BY id").all();
  const before = await installations();
  await applyD1Migrations(db, env.TEST_MIGRATIONS);
  expect((await installations()).results).toEqual(before.results);

  for (const [table, id] of [
    ["notification_accounts", "id = 'account'"],
    ["installations", "id = 'installation'"],
    ["devices", "id = 'device' AND installation_id = 'installation'"],
    ["sessions", "id = 'session' AND installation_id = 'installation'"],
    ["installation_attestations", "installation_id = 'installation' AND counter = 5"],
    ["relay_credentials", "id = 'credential'"],
    ["delivery_dedup", "event_key = 'event'"],
  ] as const) {
    const row = await db
      .prepare(`SELECT count(*) AS count FROM ${table} WHERE ${id}`)
      .first<{ count: number }>();
    expect(row?.count, table).toBe(1);
  }

  const violations = await db.prepare("PRAGMA foreign_key_check").all();
  expect(violations.results).toEqual([]);
});
