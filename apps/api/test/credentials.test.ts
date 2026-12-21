import { env } from "cloudflare:workers";
import {
  createDb,
  findActiveRelayCredential,
  MAX_RELAY_CREDENTIALS_PER_HOUR,
  revokeInstallation,
} from "@notification-service/db";
import { describe, expect, it } from "vitest";
import { hashBearerToken } from "../src/security/bearer";
import { relayCredentialMessage, sessionMessage } from "../src/security/installation-key";
import { testHash } from "./db/helpers";
import {
  call,
  type DeviceKey,
  type Enrolled,
  enrollNewDevice,
  expectProblem,
  issueTestChallenge,
} from "./helpers/api";
import { newDeviceKey } from "./helpers/device-key";
import { expectLimitReached, outcomeOf } from "./helpers/rate-limit";

type Rotated = { relay_credential_id: string; relay_secret: string };

async function rotate(
  device: DeviceKey,
  enrolled: Enrolled,
  overrides: { challenge?: string; signature?: string; token?: string } = {},
) {
  const challenge = overrides.challenge ?? (await issueTestChallenge("relay_credential"));
  return call("POST", "/v1/relay-credentials/rotate", {
    token: overrides.token ?? enrolled.session.token,
    body: {
      challenge,
      signature:
        overrides.signature ??
        (await device.sign(relayCredentialMessage(challenge, enrolled.installation_id))),
    },
  });
}

async function activeAccountOf(secret: string | undefined) {
  return (await findActiveRelayCredential(createDb(env.DB), await hashBearerToken(secret ?? "")))
    ?.accountId;
}

describe("Relay credential rotation", () => {
  it("returns a new secret and invalidates the old one on rotation with a session and device signature", async () => {
    const { device, enrolled } = await enrollNewDevice();

    const response = await rotate(device, enrolled);

    expect(response.status).toBe(201);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const body = await response.json<Rotated>();
    expect(body.relay_secret).toMatch(/^tsr_[A-Za-z0-9_-]{43}$/);
    expect(body.relay_credential_id).not.toBe(enrolled.relay_credential_id);
    expect(await activeAccountOf(body.relay_secret)).toBe(enrolled.account_id);
    expect(await activeAccountOf(enrolled.relay_secret)).toBeUndefined();
  });

  it("leaves only the most recent credential active after successive rotations", async () => {
    const { device, enrolled } = await enrollNewDevice();

    const first = await (await rotate(device, enrolled)).json<Rotated>();
    const second = await (await rotate(device, enrolled)).json<Rotated>();

    expect(await activeAccountOf(first.relay_secret)).toBeUndefined();
    expect(await activeAccountOf(second.relay_secret)).toBe(enrolled.account_id);
    const rows = await env.DB.prepare(
      "SELECT count(*) AS count FROM relay_credentials WHERE account_id = ? AND revoked_at IS NULL",
    )
      .bind(enrolled.account_id)
      .first<{ count: number }>();
    expect(rows?.count).toBe(1);
  });

  it("rejects a session alone, a different signing key, and a challenge or message for another purpose", async () => {
    const { device, enrolled } = await enrollNewDevice();
    const other = await newDeviceKey();

    const noSession = await rotate(device, enrolled, { token: "" });
    expect(noSession.headers.get("WWW-Authenticate")).toContain("Bearer");
    await expectProblem(noSession, 401);
    const challenge = await issueTestChallenge("relay_credential");
    await expectProblem(
      await rotate(device, enrolled, {
        challenge,
        signature: await other.sign(relayCredentialMessage(challenge, enrolled.installation_id)),
      }),
      401,
    );
    const sessionChallenge = await issueTestChallenge("session");
    await expectProblem(
      await rotate(device, enrolled, {
        challenge: sessionChallenge,
        signature: await device.sign(
          relayCredentialMessage(sessionChallenge, enrolled.installation_id),
        ),
      }),
      401,
    );
    const another = await issueTestChallenge("relay_credential");
    await expectProblem(
      await rotate(device, enrolled, {
        challenge: another,
        signature: await device.sign(sessionMessage(another, enrolled.installation_id)),
      }),
      401,
    );
    // None of these attempts revoked the previous credential.
    expect(await activeAccountOf(enrolled.relay_secret)).toBe(enrolled.account_id);
  });

  it("prevents rotating twice with the same challenge", async () => {
    const { device, enrolled } = await enrollNewDevice();
    const challenge = await issueTestChallenge("relay_credential");
    const signature = await device.sign(
      relayCredentialMessage(challenge, enrolled.installation_id),
    );
    expect((await rotate(device, enrolled, { challenge, signature })).status).toBe(201);

    await expectProblem(await rotate(device, enrolled, { challenge, signature }), 409);
  });

  it("rotates credentials only for the account identified by the session", async () => {
    const alice = await enrollNewDevice();
    const bob = await enrollNewDevice();

    const response = await rotate(alice.device, alice.enrolled);

    expect(response.status).toBe(201);
    expect(await activeAccountOf(bob.enrolled.relay_secret)).toBe(bob.enrolled.account_id);
  });

  it("leaves just one active credential after concurrent rotations", async () => {
    const { device, enrolled } = await enrollNewDevice();

    const responses = await Promise.all([rotate(device, enrolled), rotate(device, enrolled)]);

    expect(responses.map((response) => response.status)).toEqual([201, 201]);
    const rows = await env.DB.prepare(
      "SELECT count(*) AS count FROM relay_credentials WHERE account_id = ? AND revoked_at IS NULL",
    )
      .bind(enrolled.account_id)
      .first<{ count: number }>();
    expect(rows?.count).toBe(1);
  });

  it("preserves the challenge after an invalid signature so a valid signature can authorize rotation", async () => {
    const { device, enrolled } = await enrollNewDevice();
    const challenge = await issueTestChallenge("relay_credential");
    await expectProblem(
      await rotate(device, enrolled, { challenge, signature: await device.sign("other") }),
      401,
    );

    expect((await rotate(device, enrolled, { challenge })).status).toBe(201);
  });

  it("rejects a relay credential supplied in place of a session", async () => {
    const { device, enrolled } = await enrollNewDevice();

    await expectProblem(
      await rotate(device, enrolled, { token: enrolled.relay_secret ?? "" }),
      401,
    );
  });

  it("never stores the new plaintext secret in the database", async () => {
    const { device, enrolled } = await enrollNewDevice();
    const body = await (await rotate(device, enrolled)).json<Rotated>();

    const row = await env.DB.prepare(
      "SELECT count(*) AS count FROM relay_credentials WHERE secret_hash = ? OR secret_hash = ?",
    )
      .bind(body.relay_secret, body.relay_secret.slice(4))
      .first<{ count: number }>();
    expect(row?.count).toBe(0);
    expect(await activeAccountOf(body.relay_secret)).toBe(enrolled.account_id);
  });

  it("returns 429 above the hourly issuance limit and preserves the previous credential", async () => {
    const { device, enrolled } = await enrollNewDevice();
    // Including the credential issued at enrollment, leave one slot below the limit.
    const filler = Array.from({ length: MAX_RELAY_CREDENTIALS_PER_HOUR - 2 }, () =>
      env.DB.prepare(
        "INSERT INTO relay_credentials (id, account_id, secret_hash, created_at, revoked_at) VALUES (?, ?, ?, ?, ?)",
      ).bind(crypto.randomUUID(), enrolled.account_id, testHash(), Date.now(), Date.now()),
    );
    await env.DB.batch(filler);
    const last = await (await rotate(device, enrolled)).json<Rotated>();

    const response = await rotate(device, enrolled);

    expect(response.headers.get("Retry-After")).toBe("3600");
    await expectProblem(response, 429);
    expect(await activeAccountOf(last.relay_secret)).toBe(enrolled.account_id);
  });

  it("allows rotation even when the revocation quota is exhausted", async () => {
    const { device, enrolled } = await enrollNewDevice();
    await expectLimitReached(5, async () => {
      const response = await call("DELETE", `/v1/relay-credentials/${crypto.randomUUID()}`, {
        token: enrolled.session.token,
      });
      return outcomeOf(response.status, 404);
    });
    expect((await rotate(device, enrolled)).status).toBe(201);
  });

  it("returns 429 for excessive rotations", async () => {
    const { device, enrolled } = await enrollNewDevice();
    await expectLimitReached(5, async () =>
      outcomeOf((await rotate(device, enrolled)).status, 201),
    );
  });
});

describe("Relay credential revocation", () => {
  it("returns 204 and disables the account's own credential", async () => {
    const { enrolled } = await enrollNewDevice();

    const response = await call("DELETE", `/v1/relay-credentials/${enrolled.relay_credential_id}`, {
      token: enrolled.session.token,
    });

    expect(response.status).toBe(204);
    expect(await activeAccountOf(enrolled.relay_secret)).toBeUndefined();
  });

  it("returns 404 for foreign, revoked, or missing credentials without affecting another account", async () => {
    const alice = await enrollNewDevice();
    const bob = await enrollNewDevice();
    const revoke = (id: string | undefined) =>
      call("DELETE", `/v1/relay-credentials/${id}`, { token: alice.enrolled.session.token });

    await expectProblem(await revoke(bob.enrolled.relay_credential_id), 404);
    expect(await activeAccountOf(bob.enrolled.relay_secret)).toBe(bob.enrolled.account_id);
    expect((await revoke(alice.enrolled.relay_credential_id)).status).toBe(204);
    await expectProblem(await revoke(alice.enrolled.relay_credential_id), 404);
    await expectProblem(await revoke(crypto.randomUUID()), 404);
    await expectProblem(await revoke("not-a-uuid"), 422);
  });

  it("denies revocation without a session or with a session for a revoked installation", async () => {
    const { enrolled } = await enrollNewDevice();
    const path = `/v1/relay-credentials/${enrolled.relay_credential_id}`;

    await expectProblem(await call("DELETE", path), 401);
    await revokeInstallation(createDb(env.DB), {
      accountId: enrolled.account_id,
      installationId: enrolled.installation_id,
    });
    await expectProblem(await call("DELETE", path, { token: enrolled.session.token }), 401);
  });
});
