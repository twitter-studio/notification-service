import { env } from "cloudflare:workers";
import {
  ABANDONED_ACCOUNT_AFTER_MS,
  beginEvent,
  consumeDailyRelayQuota,
  createDb,
  createSession,
  deleteAbandonedAccount,
  deleteAccount,
  disableDeviceByUser,
  findAbandonedAccounts,
  findActiveRelayCredential,
  invalidateDevice,
  listActiveDevices,
  revokeInstallation,
} from "@notification-service/db";
import { describe, expect, it } from "vitest";
import {
  ciphertextOf,
  fingerprintOf,
  newAccount,
  registerToken,
  registerVerified,
  TOPIC,
  testDb,
  testHash,
  unique,
} from "./helpers";

async function count(table: string, column: string, value: string) {
  const row = await env.DB.prepare(`SELECT count(*) AS count FROM ${table} WHERE ${column} = ?`)
    .bind(value)
    .first<{ count: number }>();
  return row?.count;
}

describe("Installation revocation and account deletion", () => {
  it("removes the device row and releases its token when revoking an installation", async () => {
    const db = testDb();
    const alice = await newAccount(db);
    const next = await newAccount(db);
    const token = unique("token");
    await registerVerified(db, alice, token);

    expect(await revokeInstallation(db, alice)).toBe(true);

    expect(await count("devices", "installation_id", alice.installationId)).toBe(0);
    expect((await registerToken(db, next, token)).kind).toBe("registered");
    expect(await revokeInstallation(db, alice)).toBe(false);
  });

  it("prevents revoking another account's installation", async () => {
    const db = testDb();
    const alice = await newAccount(db);
    const bob = await newAccount(db);
    await registerVerified(db, alice, unique("token"));

    expect(
      await revokeInstallation(db, {
        accountId: bob.accountId,
        installationId: alice.installationId,
      }),
    ).toBe(false);
    expect(await listActiveDevices(db, alice.accountId)).toHaveLength(1);
  });

  it("removes child rows and marks the account deleted without affecting other accounts", async () => {
    const db = testDb();
    const alice = await newAccount(db);
    const bob = await newAccount(db);
    const aliceHash = testHash();
    await env.DB.prepare(
      "INSERT INTO relay_credentials (id, account_id, secret_hash) VALUES (?, ?, ?)",
    )
      .bind(unique("credential"), alice.accountId, aliceHash)
      .run();
    await registerVerified(db, alice, unique("token"));
    await registerVerified(db, bob, unique("token"));
    await beginEvent(db, { accountId: alice.accountId, eventKey: "e1" });

    expect(await deleteAccount(db, { accountId: alice.accountId })).toBe(true);

    expect(await count("installations", "account_id", alice.accountId)).toBe(0);
    expect(await count("devices", "installation_id", alice.installationId)).toBe(0);
    expect(await count("relay_credentials", "account_id", alice.accountId)).toBe(0);
    expect(await count("delivery_dedup", "account_id", alice.accountId)).toBe(0);
    expect(await findActiveRelayCredential(db, aliceHash)).toBeUndefined();
    const account = await env.DB.prepare(
      "SELECT state, deleted_at FROM notification_accounts WHERE id = ?",
    )
      .bind(alice.accountId)
      .first<{ state: string; deleted_at: number | null }>();
    expect(account?.state).toBe("deleted");
    expect(account?.deleted_at).not.toBeNull();
    expect(await listActiveDevices(db, bob.accountId)).toHaveLength(1);
    expect(await deleteAccount(db, { accountId: alice.accountId })).toBe(false);
  });
});

describe("Abandoned accounts", () => {
  const now = new Date("2026-11-04T00:00:00.000Z");
  const since = new Date(now.getTime() - ABANDONED_ACCOUNT_AFTER_MS);
  const longAgo = since.getTime() - 1;

  async function lastUsedAt(installationId: string) {
    const row = await env.DB.prepare("SELECT last_used_at FROM installations WHERE id = ?")
      .bind(installationId)
      .first<{ last_used_at: number }>();
    return row?.last_used_at;
  }

  async function setInstallationUsed(installationId: string, at: number) {
    await env.DB.prepare("UPDATE installations SET last_used_at = ? WHERE id = ?")
      .bind(at, installationId)
      .run();
  }

  async function stateOf(accountId: string) {
    const row = await env.DB.prepare("SELECT state FROM notification_accounts WHERE id = ?")
      .bind(accountId)
      .first<{ state: string }>();
    return row?.state;
  }

  it("records the installation's last use at session creation at most once a day", async () => {
    const db = testDb();
    const alice = await newAccount(db);
    const session = (at: Date) =>
      createSession(
        db,
        {
          ...alice,
          challenge: { nonce: unique("nonce"), expiresAt: at },
          session: { tokenHash: testHash(), expiresAt: new Date(at.getTime() + 60_000) },
        },
        at,
      );
    const start = new Date("2026-12-01T00:00:00.000Z");
    await setInstallationUsed(alice.installationId, start.getTime() - 2 * 24 * 60 * 60 * 1000);

    await session(start);
    expect(await lastUsedAt(alice.installationId)).toBe(start.getTime());
    await session(new Date(start.getTime() + 60 * 60 * 1000));
    expect(await lastUsedAt(alice.installationId)).toBe(start.getTime());
  });

  it("removes accounts with no recent app or relay use along with their paused and verified devices", async () => {
    const db = testDb();
    const abandoned = await newAccount(db);
    const verifiedDevice = await registerVerified(db, abandoned, unique("token"));
    await disableDeviceByUser(db, { accountId: abandoned.accountId, deviceId: verifiedDevice });
    await setInstallationUsed(abandoned.installationId, longAgo);
    const neighbor = await newAccount(db);
    await registerVerified(db, neighbor, unique("token"));

    const found = await findAbandonedAccounts(db, { since }, 1000);
    expect(found.accountIds).toContain(abandoned.accountId);
    expect(found.accountIds).not.toContain(neighbor.accountId);
    expect(await deleteAbandonedAccount(db, { accountId: abandoned.accountId, since }, now)).toBe(
      true,
    );

    expect(await stateOf(abandoned.accountId)).toBe("deleted");
    for (const [table, column] of [
      ["installations", "account_id"],
      ["relay_credentials", "account_id"],
      ["sessions", "account_id"],
    ] as const) {
      expect(await count(table, column, abandoned.accountId), table).toBe(0);
    }
    expect(await count("devices", "id", verifiedDevice)).toBe(0);
    expect(await stateOf(neighbor.accountId)).toBe("active");
    expect(await listActiveDevices(db, neighbor.accountId)).toHaveLength(1);
  });

  it("keeps accounts with app activity or relay use with a reachable device, including at the cutoff", async () => {
    const db = testDb();
    const usedApp = await newAccount(db);
    const usedAppAtEdge = await newAccount(db);
    await setInstallationUsed(usedAppAtEdge.installationId, since.getTime());
    const usedRelay = await newAccount(db);
    await registerVerified(db, usedRelay, unique("token"));
    await setInstallationUsed(usedRelay.installationId, longAgo);
    await env.DB.prepare("UPDATE relay_credentials SET last_used_at = ? WHERE account_id = ?")
      .bind(since.getTime(), usedRelay.accountId)
      .run();

    for (const account of [usedApp, usedAppAtEdge, usedRelay]) {
      expect(await deleteAbandonedAccount(db, { accountId: account.accountId, since }, now)).toBe(
        false,
      );
      expect(await stateOf(account.accountId)).toBe("active");
      expect(await count("installations", "account_id", account.accountId)).toBe(1);
    }
  });

  it("ignores credential use when there is no reachable device", async () => {
    const db = testDb();
    const noDevice = await newAccount(db);
    const disabledDevice = await newAccount(db);
    const device = await registerVerified(db, disabledDevice, unique("token"));
    await disableDeviceByUser(db, { accountId: disabledDevice.accountId, deviceId: device });
    for (const account of [noDevice, disabledDevice]) {
      await setInstallationUsed(account.installationId, longAgo);
      await env.DB.prepare("UPDATE relay_credentials SET last_used_at = ? WHERE account_id = ?")
        .bind(now.getTime(), account.accountId)
        .run();

      expect(await deleteAbandonedAccount(db, { accountId: account.accountId, since }, now)).toBe(
        true,
      );
    }
  });

  it("ignores verification lost to another installation and use of revoked credentials", async () => {
    const db = testDb();
    const takenOver = await newAccount(db);
    const token = unique("token");
    await registerVerified(db, takenOver, token);
    // A new installation verified the same token after losing its key and re-enrolling. The
    // previous row remains active but loses verification.
    await registerVerified(db, await newAccount(db), token);
    const revokedCredential = await newAccount(db);
    await registerVerified(db, revokedCredential, unique("token"));
    await env.DB.prepare("UPDATE relay_credentials SET revoked_at = ? WHERE account_id = ?")
      .bind(now.getTime(), revokedCredential.accountId)
      .run();
    for (const account of [takenOver, revokedCredential]) {
      await setInstallationUsed(account.installationId, longAgo);
      await env.DB.prepare("UPDATE relay_credentials SET last_used_at = ? WHERE account_id = ?")
        .bind(now.getTime(), account.accountId)
        .run();

      expect(await deleteAbandonedAccount(db, { accountId: account.accountId, since }, now)).toBe(
        true,
      );
    }
  });

  it("counts verified devices invalidated by APNs as reachable until device cleanup removes them", async () => {
    const db = testDb();
    const alice = await newAccount(db);
    const token = unique("token");
    const device = await registerVerified(db, alice, token);
    await invalidateDevice(db, {
      deviceId: device,
      tokenFingerprint: fingerprintOf(token),
      registrationCiphertext: ciphertextOf(token),
      invalidatedBefore: new Date(),
      apnsEnvironment: "sandbox",
      topic: TOPIC,
    });
    await setInstallationUsed(alice.installationId, longAgo);
    await env.DB.prepare("UPDATE relay_credentials SET last_used_at = ? WHERE account_id = ?")
      .bind(now.getTime(), alice.accountId)
      .run();

    expect(await deleteAbandonedAccount(db, { accountId: alice.accountId, since }, now)).toBe(
      false,
    );
  });

  it("retains revoked installations for the full retention period after revocation", async () => {
    const db = testDb();
    const recentlyRevoked = await newAccount(db);
    const longRevoked = await newAccount(db);
    for (const [account, revokedAt] of [
      [recentlyRevoked, since.getTime()],
      [longRevoked, longAgo],
    ] as const) {
      await revokeInstallation(db, account, new Date(revokedAt));
      await setInstallationUsed(account.installationId, longAgo);
    }

    expect(
      await deleteAbandonedAccount(db, { accountId: recentlyRevoked.accountId, since }, now),
    ).toBe(false);
    expect(await deleteAbandonedAccount(db, { accountId: longRevoked.accountId, since }, now)).toBe(
      true,
    );
  });

  it("leaves deleted and disabled accounts untouched", async () => {
    const db = testDb();
    const deleted = await newAccount(db);
    await deleteAccount(db, { accountId: deleted.accountId });
    const disabled = await newAccount(db);
    await setInstallationUsed(disabled.installationId, longAgo);
    await env.DB.prepare("UPDATE notification_accounts SET state = 'disabled' WHERE id = ?")
      .bind(disabled.accountId)
      .run();

    const found = await findAbandonedAccounts(db, { since }, 1000);
    for (const account of [deleted, disabled]) {
      expect(found.accountIds).not.toContain(account.accountId);
      expect(await deleteAbandonedAccount(db, { accountId: account.accountId, since }, now)).toBe(
        false,
      );
    }
    expect(await stateOf(disabled.accountId)).toBe("disabled");
    expect(await count("installations", "account_id", disabled.accountId)).toBe(1);
  });

  it("removes rows from every table referencing the account, including accepted events and daily counters", async () => {
    const db = testDb();
    const alice = await newAccount(db);
    const device = await registerVerified(db, alice, unique("token"));
    await beginEvent(db, { accountId: alice.accountId, eventKey: "e1" });
    expect(await consumeDailyRelayQuota(db, { accountId: alice.accountId, limit: 10 })).toBe(true);
    await createSession(db, {
      ...alice,
      challenge: { nonce: unique("nonce"), expiresAt: new Date(Date.now() + 60_000) },
      session: { tokenHash: testHash(), expiresAt: new Date(Date.now() + 60_000) },
    });
    await env.DB.prepare("UPDATE relay_credentials SET last_used_at = NULL WHERE account_id = ?")
      .bind(alice.accountId)
      .run();
    await setInstallationUsed(alice.installationId, longAgo);
    // A reachable device alone does not count as activity if the credential is unused.

    expect(await deleteAbandonedAccount(db, { accountId: alice.accountId, since }, now)).toBe(true);

    for (const table of [
      "delivery_dedup",
      "relay_usage",
      "relay_credentials",
      "sessions",
      "installations",
    ]) {
      expect(await count(table, "account_id", alice.accountId), table).toBe(0);
    }
    expect(await count("devices", "id", device)).toBe(0);
    expect(await count("device_verifications", "device_id", device)).toBe(0);
  });

  it("scans up to the batch limit after the previous rowid", async () => {
    const db = testDb();
    const accounts = [await newAccount(db), await newAccount(db), await newAccount(db)];
    for (const account of accounts) await setInstallationUsed(account.installationId, longAgo);
    const ids = new Set(accounts.map((account) => account.accountId));
    const seen: string[] = [];
    let afterRowid = 0;
    for (;;) {
      const found = await findAbandonedAccounts(db, { since, afterRowid }, 1);
      if (found.accountIds.length === 0) break;
      expect(found.accountIds).toHaveLength(1);
      expect(found.lastRowid).toBeGreaterThan(afterRowid);
      seen.push(...found.accountIds.filter((id) => ids.has(id)));
      afterRowid = found.lastRowid;
    }

    expect(new Set(seen)).toEqual(ids);
  });

  it("skips deletion if the app creates a session between lookup and deletion", async () => {
    const db = testDb();
    const alice = await newAccount(db);
    await setInstallationUsed(alice.installationId, longAgo);
    const racing = new Proxy(env.DB, {
      get(target, property, receiver) {
        if (property === "batch") {
          return async (statements: D1PreparedStatement[]) => {
            await setInstallationUsed(alice.installationId, now.getTime());
            return target.batch(statements);
          };
        }
        const value = Reflect.get(target, property, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as D1Database;

    expect(
      await deleteAbandonedAccount(createDb(racing), { accountId: alice.accountId, since }, now),
    ).toBe(false);

    expect(await stateOf(alice.accountId)).toBe("active");
    expect(await count("installations", "account_id", alice.accountId)).toBe(1);
    expect(await count("relay_credentials", "account_id", alice.accountId)).toBe(1);
  });
});
