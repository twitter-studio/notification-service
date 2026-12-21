import { env } from "cloudflare:workers";
import {
  type BearerTokenHash,
  type Db,
  deleteRevokedRelayCredentials,
  findActiveRelayCredential,
  isUniqueViolation,
  LAST_USED_RESOLUTION_MS,
  MAX_RELAY_CREDENTIALS_PER_HOUR,
  markRelayCredentialUsed,
  revokeInstallation,
  revokeRelayCredential,
  rotateRelayCredential,
  schema,
} from "@notification-service/db";
import { describe, expect, it } from "vitest";
import { consumedChallenge, newAccount, testDb, testHash, unique } from "./helpers";

const now = new Date("2026-11-04T00:00:00.000Z");

async function createRelayCredential(
  db: Db,
  input: { accountId: string; secretHash: BearerTokenHash; expiresAt?: Date },
) {
  const id = crypto.randomUUID();
  await db.insert(schema.relayCredentials).values({ id, ...input });
  return id;
}

async function lastUsedAt(credentialId: string) {
  const row = await env.DB.prepare("SELECT last_used_at FROM relay_credentials WHERE id = ?")
    .bind(credentialId)
    .first<{ last_used_at: number | null }>();
  return row?.last_used_at;
}

describe("Relay credentials", () => {
  it("identifies only the credential's account by hash", async () => {
    const db = testDb();
    const alice = await newAccount(db);
    const bob = await newAccount(db);
    const aliceHash = testHash();
    const bobHash = testHash();
    await createRelayCredential(db, { accountId: alice.accountId, secretHash: aliceHash });
    await createRelayCredential(db, { accountId: bob.accountId, secretHash: bobHash });

    expect((await findActiveRelayCredential(db, aliceHash, now))?.accountId).toBe(alice.accountId);
    expect((await findActiveRelayCredential(db, bobHash, now))?.accountId).toBe(bob.accountId);
    expect(await findActiveRelayCredential(db, unique("unknown"), now)).toBeUndefined();
  });

  it("rejects duplicate hashes", async () => {
    const db = testDb();
    const alice = await newAccount(db);
    const hash = testHash();
    await createRelayCredential(db, { accountId: alice.accountId, secretHash: hash });

    await expect(
      createRelayCredential(db, { accountId: alice.accountId, secretHash: hash }),
    ).rejects.toSatisfy((error) => isUniqueViolation(error, "relay_credentials.secret_hash"));
  });

  it("rejects expired credentials", async () => {
    const db = testDb();
    const alice = await newAccount(db);
    const hash = testHash();
    const expiresAt = new Date(now.getTime() + 1);
    await createRelayCredential(db, { accountId: alice.accountId, secretHash: hash, expiresAt });

    expect(await findActiveRelayCredential(db, hash, now)).toBeDefined();
    expect(await findActiveRelayCredential(db, hash, expiresAt)).toBeUndefined();
  });

  it("allows revocation only within the caller's account and disables the credential", async () => {
    const db = testDb();
    const alice = await newAccount(db);
    const bob = await newAccount(db);
    const hash = testHash();
    const credential = await createRelayCredential(db, {
      accountId: alice.accountId,
      secretHash: hash,
    });

    expect(
      await revokeRelayCredential(db, { accountId: bob.accountId, credentialId: credential }, now),
    ).toBe(false);
    expect(await findActiveRelayCredential(db, hash, now)).toBeDefined();

    expect(
      await revokeRelayCredential(
        db,
        { accountId: alice.accountId, credentialId: credential },
        now,
      ),
    ).toBe(true);
    expect(await findActiveRelayCredential(db, hash, now)).toBeUndefined();
    expect(
      await revokeRelayCredential(
        db,
        { accountId: alice.accountId, credentialId: credential },
        now,
      ),
    ).toBe(false);
  });

  it("rejects credentials for disabled and deleted accounts", async () => {
    const db = testDb();
    for (const state of ["disabled", "deleted"]) {
      const account = await newAccount(db);
      const hash = testHash();
      await createRelayCredential(db, { accountId: account.accountId, secretHash: hash });

      await env.DB.prepare("UPDATE notification_accounts SET state = ? WHERE id = ?")
        .bind(state, account.accountId)
        .run();

      expect(await findActiveRelayCredential(db, hash, now), state).toBeUndefined();
    }
  });

  it("records last use at intervals only for the account's own unrevoked credentials", async () => {
    const db = testDb();
    const alice = await newAccount(db);
    const bob = await newAccount(db);
    const credential = await createRelayCredential(db, {
      accountId: alice.accountId,
      secretHash: testHash(),
    });

    await markRelayCredentialUsed(db, { accountId: bob.accountId, credentialId: credential }, now);
    expect(await lastUsedAt(credential)).toBeNull();

    await markRelayCredentialUsed(
      db,
      { accountId: alice.accountId, credentialId: credential },
      now,
    );
    expect(await lastUsedAt(credential)).toBe(now.getTime());

    const soon = new Date(now.getTime() + LAST_USED_RESOLUTION_MS - 1);
    await markRelayCredentialUsed(
      db,
      { accountId: alice.accountId, credentialId: credential },
      soon,
    );
    expect(await lastUsedAt(credential)).toBe(now.getTime());

    await revokeRelayCredential(db, { accountId: alice.accountId, credentialId: credential }, now);
    const later = new Date(now.getTime() + LAST_USED_RESOLUTION_MS + 1);
    await markRelayCredentialUsed(
      db,
      { accountId: alice.accountId, credentialId: credential },
      later,
    );
    expect(await lastUsedAt(credential)).toBe(now.getTime());
  });

  it("revokes all active credentials for the account on rotation and keeps only the new credential", async () => {
    const db = testDb();
    const alice = await newAccount(db);
    const bob = await newAccount(db);
    const old = [testHash(), testHash()];
    for (const secretHash of old) {
      await createRelayCredential(db, { accountId: alice.accountId, secretHash });
    }
    const bobHash = testHash();
    await createRelayCredential(db, { accountId: bob.accountId, secretHash: bobHash });
    const newHash = testHash();

    const rotation = await rotateRelayCredential(
      db,
      { ...alice, challenge: consumedChallenge(), secretHash: newHash },
      now,
    );

    expect(rotation.kind).toBe("rotated");
    expect(await findActiveRelayCredential(db, newHash, now)).toEqual({
      id: rotation.kind === "rotated" ? rotation.credentialId : undefined,
      accountId: alice.accountId,
    });
    for (const secretHash of old) {
      expect(await findActiveRelayCredential(db, secretHash, now)).toBeUndefined();
    }
    expect((await findActiveRelayCredential(db, bobHash, now))?.accountId).toBe(bob.accountId);
  });

  it("leaves data unchanged for foreign installations, disabled accounts, and revoked installations", async () => {
    const db = testDb();
    const alice = await newAccount(db);
    const bob = await newAccount(db);
    const aliceHash = testHash();
    await createRelayCredential(db, { accountId: alice.accountId, secretHash: aliceHash });
    const rotateAlice = (installationId: string) =>
      rotateRelayCredential(
        db,
        {
          accountId: alice.accountId,
          installationId,
          challenge: consumedChallenge(),
          secretHash: testHash(),
        },
        now,
      );

    expect(await rotateAlice(bob.installationId)).toEqual({ kind: "rejected" });
    await env.DB.prepare("UPDATE notification_accounts SET state = 'disabled' WHERE id = ?")
      .bind(alice.accountId)
      .run();
    expect(await rotateAlice(alice.installationId)).toEqual({ kind: "rejected" });
    await env.DB.prepare("UPDATE notification_accounts SET state = 'active' WHERE id = ?")
      .bind(alice.accountId)
      .run();
    expect(await findActiveRelayCredential(db, aliceHash, now)).toBeDefined();

    await revokeInstallation(db, alice);
    expect(await rotateAlice(alice.installationId)).toEqual({ kind: "rejected" });
    const rows = await env.DB.prepare(
      "SELECT count(*) AS count FROM relay_credentials WHERE account_id = ?",
    )
      .bind(alice.accountId)
      .first<{ count: number }>();
    // Only the credential created at enrollment and the one inserted above remain.
    expect(rows?.count).toBe(2);
  });

  it("preserves the old credential and makes no changes above the hourly issuance limit", async () => {
    const db = testDb();
    const alice = await newAccount(db);
    // Enrollment already created one credential.
    for (let index = 1; index < MAX_RELAY_CREDENTIALS_PER_HOUR; index++) {
      const rotation = await rotateRelayCredential(
        db,
        { ...alice, challenge: consumedChallenge(), secretHash: testHash() },
        new Date(),
      );
      expect(rotation.kind, String(index)).toBe("rotated");
    }
    const lastHash = testHash();
    await env.DB.prepare(
      "UPDATE relay_credentials SET secret_hash = ? WHERE account_id = ? AND revoked_at IS NULL",
    )
      .bind(lastHash, alice.accountId)
      .run();

    expect(
      await rotateRelayCredential(
        db,
        { ...alice, challenge: consumedChallenge(), secretHash: testHash() },
        new Date(),
      ),
    ).toEqual({ kind: "rejected" });
    expect(await findActiveRelayCredential(db, lastHash)).toBeDefined();
    // Another credential can be issued after an hour.
    expect(
      (
        await rotateRelayCredential(
          db,
          { ...alice, challenge: consumedChallenge(), secretHash: testHash() },
          new Date(Date.now() + 60 * 60 * 1000 + 1),
        )
      ).kind,
    ).toBe("rotated");
  });

  it("revokes the account's credentials when revoking an installation", async () => {
    const db = testDb();
    const alice = await newAccount(db);
    const bob = await newAccount(db);
    const aliceHash = testHash();
    const bobHash = testHash();
    await createRelayCredential(db, { accountId: alice.accountId, secretHash: aliceHash });
    await createRelayCredential(db, { accountId: bob.accountId, secretHash: bobHash });

    await revokeInstallation(db, alice, now);

    expect(await findActiveRelayCredential(db, aliceHash, now)).toBeUndefined();
    const row = await env.DB.prepare(
      "SELECT revoked_at FROM relay_credentials WHERE secret_hash = ?",
    )
      .bind(aliceHash)
      .first<{ revoked_at: number | null }>();
    expect(row?.revoked_at).toBe(now.getTime());
    expect((await findActiveRelayCredential(db, bobHash, now))?.accountId).toBe(bob.accountId);
  });

  it("rejects even unrevoked credentials for accounts without an active installation", async () => {
    const db = testDb();
    const alice = await newAccount(db);
    const hash = testHash();
    await createRelayCredential(db, { accountId: alice.accountId, secretHash: hash });
    await env.DB.prepare("UPDATE installations SET revoked_at = ? WHERE id = ?")
      .bind(now.getTime(), alice.installationId)
      .run();

    expect(await findActiveRelayCredential(db, hash, now)).toBeUndefined();
  });

  it("rejects plaintext tokens and hashes outside the 43-character SHA-256 Base64URL format", async () => {
    const db = testDb();
    const alice = await newAccount(db);

    for (const value of [`tsr_${"A".repeat(43)}`, `${"A".repeat(42)}=`, `${"A".repeat(42)}+`]) {
      await expect(
        env.DB.prepare(
          "INSERT INTO relay_credentials (id, account_id, secret_hash) VALUES (?, ?, ?)",
        )
          .bind(unique("credential"), alice.accountId, value)
          .run(),
        value,
      ).rejects.toThrow(/CHECK/);
    }
  });

  it("deletes only revoked credentials past their retention period", async () => {
    const db = testDb();
    const alice = await newAccount(db);
    const old = testHash();
    const recent = testHash();
    await createRelayCredential(db, { accountId: alice.accountId, secretHash: old });
    await createRelayCredential(db, { accountId: alice.accountId, secretHash: recent });
    const before = new Date("2001-01-01T00:00:00.000Z");
    await env.DB.batch([
      env.DB.prepare("UPDATE relay_credentials SET revoked_at = ? WHERE secret_hash = ?").bind(
        before.getTime() - 1,
        old,
      ),
      env.DB.prepare("UPDATE relay_credentials SET revoked_at = ? WHERE secret_hash = ?").bind(
        before.getTime(),
        recent,
      ),
    ]);

    await deleteRevokedRelayCredentials(db, before);

    const rows = await env.DB.prepare(
      "SELECT secret_hash FROM relay_credentials WHERE secret_hash IN (?, ?)",
    )
      .bind(old, recent)
      .all<{ secret_hash: string }>();
    expect(rows.results.map((row) => row.secret_hash)).toEqual([recent]);
  });

  it("prevents rotating twice with the same challenge", async () => {
    const db = testDb();
    const alice = await newAccount(db);
    const challenge = consumedChallenge();
    await rotateRelayCredential(db, { ...alice, challenge, secretHash: testHash() }, now);

    await expect(
      rotateRelayCredential(db, { ...alice, challenge, secretHash: testHash() }, now),
    ).rejects.toSatisfy((error) => isUniqueViolation(error, "used_challenges.nonce"));
  });
});
