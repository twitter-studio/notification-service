import { env } from "cloudflare:workers";
import {
  enrollInstallation,
  findActiveRelayCredential,
  findActiveSession,
  isUniqueViolation,
} from "@notification-service/db";
import { describe, expect, it } from "vitest";
import { consumedChallenge, testDb, testHash, testSession, unique } from "./helpers";

describe("Enrollment of accounts, installations, and relay credentials", () => {
  it("creates an account with a UUID independent of the X ID along with an installation, credential and session", async () => {
    const db = testDb();
    const secretHash = testHash();
    const session = testSession();

    const enrolled = await enrollInstallation(db, {
      publicKey: unique("key"),
      relaySecretHash: secretHash,
      challenge: consumedChallenge(),
      session,
    });

    expect(enrolled.created).toBe(true);
    expect(enrolled.accountId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
    expect((await findActiveRelayCredential(db, secretHash))?.accountId).toBe(enrolled.accountId);
    expect(await findActiveSession(db, session.tokenHash)).toMatchObject({
      accountId: enrolled.accountId,
      installationId: enrolled.installationId,
    });
  });

  it("returns the existing account and installation on retries with the same public key", async () => {
    const db = testDb();
    const publicKey = unique("key");
    const first = await enrollInstallation(db, {
      publicKey,
      relaySecretHash: testHash(),
      challenge: consumedChallenge(),
      session: testSession(),
    });

    const retried = await enrollInstallation(db, {
      publicKey,
      relaySecretHash: testHash(),
      challenge: consumedChallenge(),
      session: testSession(),
    });

    expect(retried).toEqual({
      accountId: first.accountId,
      installationId: first.installationId,
      created: false,
    });
  });

  it("leaves no account or installation after a partial failure", async () => {
    const db = testDb();
    const takenHash = testHash();
    await enrollInstallation(db, {
      publicKey: unique("key"),
      relaySecretHash: takenHash,
      challenge: consumedChallenge(),
      session: testSession(),
    });
    const publicKey = unique("key");

    await expect(
      enrollInstallation(db, {
        publicKey,
        relaySecretHash: takenHash,
        challenge: consumedChallenge(),
        session: testSession(),
      }),
    ).rejects.toThrow(/UNIQUE/);

    const installation = await env.DB.prepare(
      "SELECT count(*) AS count FROM installations WHERE public_key = ?",
    )
      .bind(publicKey)
      .first<{ count: number }>();
    expect(installation?.count).toBe(0);
  });

  it("rolls back enrollment and challenge consumption if the session cannot be inserted", async () => {
    const db = testDb();
    const session = testSession();
    await enrollInstallation(db, {
      publicKey: unique("key"),
      relaySecretHash: testHash(),
      challenge: consumedChallenge(),
      session,
    });
    const input = {
      publicKey: unique("key"),
      relaySecretHash: testHash(),
      challenge: consumedChallenge(),
    };

    await expect(enrollInstallation(db, { ...input, session })).rejects.toSatisfy((error) =>
      isUniqueViolation(error, "sessions.token_hash"),
    );
    expect((await enrollInstallation(db, { ...input, session: testSession() })).created).toBe(true);
  });

  it("allows only one active installation per account", async () => {
    const enrolled = await enrollInstallation(testDb(), {
      publicKey: unique("key"),
      relaySecretHash: testHash(),
      challenge: consumedChallenge(),
      session: testSession(),
    });

    const second = env.DB.prepare(
      "INSERT INTO installations (id, account_id, public_key) VALUES (?, ?, ?)",
    ).bind(unique("installation"), enrolled.accountId, unique("key"));

    await expect(second.run()).rejects.toThrow(/UNIQUE/);
  });

  it("refuses to return a disabled account on retry with its public key", async () => {
    const db = testDb();
    const publicKey = unique("key");
    const first = await enrollInstallation(db, {
      publicKey,
      relaySecretHash: testHash(),
      challenge: consumedChallenge(),
      session: testSession(),
    });
    await env.DB.prepare("UPDATE notification_accounts SET state = 'disabled' WHERE id = ?")
      .bind(first.accountId)
      .run();

    await expect(
      enrollInstallation(db, {
        publicKey,
        relaySecretHash: testHash(),
        challenge: consumedChallenge(),
        session: testSession(),
      }),
    ).rejects.toSatisfy((error) => isUniqueViolation(error, "installations.public_key"));
  });
});
