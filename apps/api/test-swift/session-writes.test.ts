import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app";
import { notConfiguredVerificationSender } from "../src/devices/verification";
import { notConfiguredPushGateway } from "../src/notifications/push";
import { challengeKeyFromEnv, issueChallenge } from "../src/security/challenge";
import { toBase64Url } from "../src/security/encoding";
import { enrollmentMessage, sessionMessage } from "../src/security/installation-key";
import { newDeviceKey } from "../test/helpers/device-key";
import { authorities, newAppAttestKey, type Prove } from "./support/app-attest";
import { createSwiftRelay } from "./support/relay";

const typescript = createApp({ appAttestVerifier: authorities.verifier });
const swift = createSwiftRelay({
  appAttestRoots: authorities.verifier.roots,
  gateway: () => ({
    push: notConfiguredPushGateway,
    sendDeviceVerification: notConfiguredVerificationSender,
  }),
});

/** Runs after a request has read the installation and before it writes. */
let beforeWrite: () => Promise<unknown> = async () => {};
const bindings = {
  ...env,
  CLIENT_RATE_LIMITER: { limit: async () => ({ success: true }) },
  INSTALLATION_RATE_LIMITER: {
    limit: async () => {
      await beforeWrite();
      return { success: true };
    },
  },
} as Env;

const run = (sql: string, ...values: unknown[]) =>
  env.DB.prepare(sql)
    .bind(...values)
    .run();
const first = (sql: string, ...values: unknown[]) =>
  env.DB.prepare(sql)
    .bind(...values)
    .first();
const newKeyId = () => toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
const attest = (id: string, keyId = newKeyId()) =>
  run(
    `INSERT INTO installation_attestations VALUES (?1, ?2, 'p', 0, 'a', 'development', 'ar1.x')`,
    id,
    keyId,
  );
const newChallenge = async (purpose: "enroll" | "session") =>
  (await issueChallenge(await challengeKeyFromEnv(env), purpose)).challenge;

describe.each(["typescript", "swift"] as const)("Session writes in %s", (version) => {
  beforeEach(() => {
    beforeWrite = async () => {};
    vi.spyOn(console, "info").mockImplementation(() => {});
  });

  async function post(path: string, body: unknown) {
    const request = new Request(`https://notification.test${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const context = createExecutionContext();
    return version === "swift"
      ? swift.fetch(request as never, bindings, context)
      : typescript.fetch(request, bindings, context);
  }

  async function enroll() {
    const device = await newDeviceKey();
    const challenge = await newChallenge("enroll");
    const response = await post("/v1/enrollments", {
      challenge,
      public_key: device.publicKey,
      signature: await device.sign(enrollmentMessage(challenge, device.publicKey)),
      invite_code: "test-invite-code-0123456789",
    });
    expect(response.status).toBe(201);
    const body = await response.json<{ installation_id: string; account_id: string }>();
    const id = body.installation_id;
    return {
      id,
      accountId: body.account_id,
      async renew(prove?: Prove) {
        const challenge = await newChallenge("session");
        const message = sessionMessage(challenge, id);
        const response = await post("/v1/sessions", {
          installation_id: id,
          challenge,
          signature: await device.sign(message),
          ...(prove && { app_attest: await prove(message) }),
        });
        return response.status;
      },
      sessions: async () =>
        (await first("SELECT count(*) AS n FROM sessions WHERE installation_id = ?1", id))?.n,
      installation: () => first("SELECT * FROM installations WHERE id = ?1", id),
      attestation: () =>
        first("SELECT * FROM installation_attestations WHERE installation_id = ?1", id),
    };
  }

  it("promotes a pending installation and removes its earlier sessions", async () => {
    const installation = await enroll();
    const key = await newAppAttestKey();

    expect(await installation.renew()).toBe(201);
    expect(await installation.sessions()).toBe(2);
    expect(await installation.renew(key.attest)).toBe(201);

    expect(await installation.sessions()).toBe(1);
    expect(await installation.installation()).toMatchObject({ attestation_state: "verified" });
    expect(await installation.attestation()).toMatchObject({
      key_id: key.id,
      counter: 0,
      app_id: "TESTTEAM01.com.example.attest",
      environment: "development",
    });
    expect(await installation.renew()).toBe(401);
  });

  it("lets one of two concurrent renewals use a counter", async () => {
    const installation = await enroll();
    const key = await newAppAttestKey();
    expect(await installation.renew(key.attest)).toBe(201);
    let waiting = 0;
    let release = () => {};
    const bothHaveRead = new Promise<void>((resolve) => {
      release = resolve;
    });
    beforeWrite = async () => {
      waiting += 1;
      if (waiting === 2) release();
      await bothHaveRead;
    };

    const statuses = await Promise.all([1, 2].map(() => installation.renew(key.assert(1))));

    expect(statuses.sort()).toEqual([201, 401]);
    expect(await installation.attestation()).toMatchObject({ counter: 1 });
    expect(await installation.sessions()).toBe(2);
  });

  it("refuses an assertion if the stored counter is not the one that was read", async () => {
    const installation = await enroll();
    const key = await newAppAttestKey();
    expect(await installation.renew(key.attest)).toBe(201);
    expect(await installation.renew(key.assert(1))).toBe(201);
    beforeWrite = () =>
      run(
        "UPDATE installation_attestations SET counter = 0 WHERE installation_id = ?1",
        installation.id,
      );

    expect(await installation.renew(key.assert(2))).toBe(401);
    expect(await installation.attestation()).toMatchObject({ counter: 0 });
  });

  it("replaces a key only if it is still the one that was read", async () => {
    const installation = await enroll();
    const [old, replacement, late] = [
      await newAppAttestKey(),
      await newAppAttestKey(),
      await newAppAttestKey(),
    ];
    const other = newKeyId();
    expect(await installation.renew(old.attest)).toBe(201);
    expect(await installation.renew(old.assert(1))).toBe(201);
    expect(await installation.renew(replacement.attest)).toBe(201);
    expect(await installation.attestation()).toMatchObject({ key_id: replacement.id, counter: 0 });

    beforeWrite = () =>
      run(
        "UPDATE installation_attestations SET key_id = ?2 WHERE installation_id = ?1",
        installation.id,
        other,
      );
    expect(await installation.renew(late.attest)).toBe(401);
    expect(await installation.attestation()).toMatchObject({ key_id: other });
  });

  const revoke = "UPDATE installations SET revoked_at = 1 WHERE id = ?1";
  const disable = `UPDATE notification_accounts SET state = 'disabled'
    WHERE id = (SELECT account_id FROM installations WHERE id = ?1)`;
  it.each([
    ["no proof", undefined, revoke],
    ["no proof", undefined, disable],
    ["an attestation", "attestation", revoke],
    ["an attestation", "attestation", disable],
    ["an assertion", "assertion", revoke],
    ["an assertion", "assertion", disable],
  ] as const)("creates nothing with %s (%s) after %s", async (_, kind, sql) => {
    const installation = await enroll();
    const key = await newAppAttestKey();
    if (kind === "assertion") expect(await installation.renew(key.attest)).toBe(201);
    const prove = { attestation: key.attest, assertion: key.assert(1) };
    const [sessions, attestation] = [
      await installation.sessions(),
      await installation.attestation(),
    ];
    beforeWrite = () => run(sql, installation.id);

    expect(await installation.renew(kind && prove[kind])).toBe(401);
    expect(await installation.sessions()).toBe(sessions);
    expect(await installation.attestation()).toEqual(attestation);
  });

  it("requires a proof as soon as another request verified the installation", async () => {
    const verified = await enroll();
    beforeWrite = () =>
      run("UPDATE installations SET attestation_state = 'verified' WHERE id = ?1", verified.id);
    expect(await verified.renew()).toBe(401);

    const attested = await enroll();
    beforeWrite = () => attest(attested.id);
    expect(await attested.renew()).toBe(401);
  });

  it("keeps the first of two concurrent attestations", async () => {
    const installation = await enroll();
    const keyId = newKeyId();
    beforeWrite = () => attest(installation.id, keyId);

    expect(await installation.renew((await newAppAttestKey()).attest)).toBe(401);
    expect(await installation.attestation()).toMatchObject({ key_id: keyId });
    expect(await installation.installation()).toMatchObject({ attestation_state: "pending" });
    expect(await installation.sessions()).toBe(1);
  });

  it("keeps the five newest sessions of the installation", async () => {
    const [installation, other] = [await enroll(), await enroll()];
    await run("UPDATE sessions SET created_at = 1 WHERE installation_id = ?1", installation.id);
    for (let count = 0; count < 5; count++) expect(await installation.renew()).toBe(201);

    expect(await installation.sessions()).toBe(5);
    expect(
      await first(
        "SELECT 1 FROM sessions WHERE installation_id = ?1 AND created_at = 1",
        installation.id,
      ),
    ).toBeNull();
    expect(await other.sessions()).toBe(1);
  });

  it("records the last use at most once a day", async () => {
    const installation = await enroll();
    const setLastUse = async (time: number) => {
      await run("UPDATE installations SET last_used_at = ?2 WHERE id = ?1", installation.id, time);
      expect(await installation.renew()).toBe(201);
      return (await installation.installation())?.last_used_at as number;
    };
    const now = Date.now();
    const hour = 60 * 60 * 1000;

    expect(await setLastUse(now - 23 * hour)).toBe(now - 23 * hour);
    expect(await setLastUse(now - 25 * hour)).toBeGreaterThanOrEqual(now);
  });
});
