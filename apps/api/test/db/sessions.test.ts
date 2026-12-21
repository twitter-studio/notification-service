import { env } from "cloudflare:workers";
import {
  createSession,
  deleteAccountFromInstallation,
  deleteExpiredAuthRecords,
  findActiveSession,
  isUniqueViolation,
  MAX_SESSIONS_PER_INSTALLATION,
  revokeInstallation,
} from "@notification-service/db";
import { describe, expect, it } from "vitest";
import { consumedChallenge, newAccount, testDb, testHash, unique } from "./helpers";

const now = new Date("2026-11-04T00:00:00.000Z");
const later = new Date(now.getTime() + 60 * 60 * 1000);

function newChallenge() {
  return { nonce: unique("nonce"), expiresAt: later };
}

describe("Sessions", () => {
  it("creates sessions only for active installations and retrieves them by token hash", async () => {
    const db = testDb();
    const alice = await newAccount(db);
    const bob = await newAccount(db);
    const tokenHash = testHash();

    expect(
      await createSession(
        db,
        {
          accountId: bob.accountId,
          installationId: alice.installationId,
          challenge: newChallenge(),
          attestation: { kind: "none" },
          session: { tokenHash: testHash(), expiresAt: later },
        },
        now,
      ),
    ).toBeUndefined();
    const id = await createSession(
      db,
      {
        ...alice,
        challenge: newChallenge(),
        attestation: { kind: "none" },
        session: { tokenHash, expiresAt: later },
      },
      now,
    );

    expect(id).toBeDefined();
    expect(await findActiveSession(db, tokenHash, now)).toEqual({
      sessionId: id,
      ...{ accountId: alice.accountId, installationId: alice.installationId },
    });
  });

  it("prevents a second session with the same challenge", async () => {
    const db = testDb();
    const alice = await newAccount(db);
    const challenge = newChallenge();
    await createSession(
      db,
      {
        ...alice,
        challenge,
        attestation: { kind: "none" },
        session: { tokenHash: testHash(), expiresAt: later },
      },
      now,
    );

    await expect(
      createSession(
        db,
        {
          ...alice,
          challenge,
          attestation: { kind: "none" },
          session: { tokenHash: testHash(), expiresAt: later },
        },
        now,
      ),
    ).rejects.toSatisfy((error) => isUniqueViolation(error, "used_challenges.nonce"));
  });

  it("keeps only the newest sessions up to the per-installation limit", async () => {
    const db = testDb();
    const alice = await newAccount(db, now);
    const bob = await newAccount(db, now);
    const bobHash = testHash();
    await createSession(
      db,
      {
        ...bob,
        challenge: newChallenge(),
        attestation: { kind: "none" },
        session: { tokenHash: bobHash, expiresAt: later },
      },
      now,
    );
    const hashes = Array.from({ length: MAX_SESSIONS_PER_INSTALLATION + 1 }, () => testHash());
    for (const [index, tokenHash] of hashes.entries()) {
      await createSession(
        db,
        {
          ...alice,
          challenge: newChallenge(),
          attestation: { kind: "none" },
          session: { tokenHash, expiresAt: later },
        },
        new Date(now.getTime() + index + 1),
      );
    }

    const active = new Date(now.getTime() + hashes.length);
    const [oldest, ...newest] = hashes;
    expect(await findActiveSession(db, oldest ?? "", active)).toBeUndefined();
    for (const tokenHash of newest) {
      expect(await findActiveSession(db, tokenHash, active)).toBeDefined();
    }
    const rows = await env.DB.prepare(
      "SELECT count(*) AS count FROM sessions WHERE installation_id = ?",
    )
      .bind(alice.installationId)
      .first<{ count: number }>();
    expect(rows?.count).toBe(MAX_SESSIONS_PER_INSTALLATION);
    // Keep other installations' sessions intact.
    expect(await findActiveSession(db, bobHash, active)).toBeDefined();
  });

  it("rejects expired sessions and sessions for revoked installations or deleted accounts, removing rows on revocation or deletion", async () => {
    const db = testDb();
    const expired = await newAccount(db);
    const revoked = await newAccount(db);
    const deleted = await newAccount(db);
    const hashes = { expired: testHash(), revoked: testHash(), deleted: testHash() };
    await createSession(
      db,
      {
        ...expired,
        challenge: newChallenge(),
        attestation: { kind: "none" },
        session: { tokenHash: hashes.expired, expiresAt: now },
      },
      now,
    );
    await createSession(
      db,
      {
        ...revoked,
        challenge: newChallenge(),
        attestation: { kind: "none" },
        session: { tokenHash: hashes.revoked, expiresAt: later },
      },
      now,
    );
    await createSession(
      db,
      {
        ...deleted,
        challenge: newChallenge(),
        attestation: { kind: "none" },
        session: { tokenHash: hashes.deleted, expiresAt: later },
      },
      now,
    );

    await revokeInstallation(db, revoked);
    await deleteAccountFromInstallation(db, { ...deleted, challenge: consumedChallenge() });

    expect(await findActiveSession(db, hashes.expired, now)).toBeUndefined();
    for (const account of [revoked, deleted]) {
      const row = await env.DB.prepare(
        "SELECT count(*) AS count FROM sessions WHERE installation_id = ?",
      )
        .bind(account.installationId)
        .first<{ count: number }>();
      expect(row?.count).toBe(0);
    }
  });

  it("deletes expired challenge and session records and counts deletions per table", async () => {
    const db = testDb();
    const alice = await newAccount(db);
    const past = new Date("2000-01-01T00:00:00.000Z");
    await createSession(
      db,
      {
        ...alice,
        challenge: { nonce: unique("nonce"), expiresAt: past },
        attestation: { kind: "none" },
        session: { tokenHash: testHash(), expiresAt: past },
      },
      past,
    );

    const result = await deleteExpiredAuthRecords(db, now);

    expect(result.challenges).toBeGreaterThanOrEqual(1);
    expect(result.sessions).toBeGreaterThanOrEqual(1);
  });
});
