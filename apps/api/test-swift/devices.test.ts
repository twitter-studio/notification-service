import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DeviceVerificationPush } from "../src/devices/verification";
import { keyCheckValue, loadDeviceTokenKeys, openDeviceToken } from "../src/security/device-token";
import { deviceMessage } from "../src/security/installation-key";
import { rateLimitKeyOf } from "../src/security/rate-limit";
import { enrollNewDevice } from "../test/helpers/api";
import { signingConfiguration } from "../test/helpers/apns";
import swiftEntry from "./support/entry";
import { expectSame } from "./support/recorded";
import {
  bearer,
  challengeFor,
  type Owner,
  observed,
  resetObserved,
  run,
  send,
  type Version,
  versions,
} from "./support/versions";

const topic = env.APNS_TOPICS;
const newToken = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
type Input = { token?: string; environment?: string; topic?: string; enabled?: unknown };

/** Registers a device. `change` alters the body after signing. */
async function register(
  version: Version,
  owner: Owner,
  input: Input = {},
  change: object = {},
  bindings: object = {},
) {
  const { token = newToken(), environment = "sandbox", enabled } = input;
  const id = owner.enrolled.installation_id;
  const challenge = await challengeFor("device");
  const signature = await owner.device.sign(
    deviceMessage(challenge, id, {
      apnsEnvironment: environment,
      topic: input.topic ?? topic,
      apnsToken: token.toLowerCase(),
      enabled: enabled as boolean | undefined,
    }),
  );
  const body = {
    apns_token: token,
    apns_environment: environment,
    topic: input.topic ?? topic,
    enabled,
    challenge,
    signature,
    ...change,
  };
  return send(version, "PUT", `/v1/devices/${id}`, { headers: bearer(owner), body, bindings });
}
const confirm = (version: Version, owner: Owner, code: string) =>
  send(version, "POST", `/v1/devices/${owner.enrolled.installation_id}/verification`, {
    headers: bearer(owner),
    body: { code },
  });
const row = (owner: Owner) =>
  env.DB.prepare("SELECT * FROM devices WHERE installation_id = ?1")
    .bind(owner.enrolled.installation_id)
    .first<Record<string, string | number | null>>();
const codeRow = async (owner: Owner) =>
  env.DB.prepare("SELECT * FROM device_verifications WHERE device_id = ?1")
    .bind((await row(owner))?.id ?? "")
    .first<Record<string, string | number | null>>();
const isNow = (time: unknown, offset = 0) =>
  expect(Math.abs(Number(time) - offset - Date.now())).toBeLessThan(10_000);

let pushes: DeviceVerificationPush[] = [];
beforeEach(() => {
  resetObserved();
  pushes = [];
  observed.sendCode = async (push) => {
    pushes.push(push);
    return true;
  };
});

describe.each(versions)("Devices in %s", (version) => {
  it("stores a ciphertext that the TypeScript version reads", async () => {
    const owner = await enrollNewDevice();
    const token = newToken().toUpperCase();

    const response = await register(version, owner, { token });

    expect(response.status).toBe(200);
    const stored = await row(owner);
    const expected = {
      ciphertext: String(stored?.apns_token_ciphertext),
      fingerprint: String(stored?.token_fingerprint),
      installationId: owner.enrolled.installation_id,
      apnsEnvironment: "sandbox" as const,
      topic,
    };
    const keys = await loadDeviceTokenKeys(env);
    expect(await openDeviceToken(keys, expected)).toBe(token.toLowerCase());
    expect(JSON.parse(response.text)).toEqual({
      device_id: stored?.id,
      state: "active",
      verified: false,
      verification_sent: true,
    });
    expect(pushes).toEqual([
      {
        deviceId: stored?.id,
        tokenFingerprint: expected.fingerprint,
        registrationCiphertext: expected.ciphertext,
        apnsToken: token.toLowerCase(),
        apnsEnvironment: "sandbox",
        topic,
        code: expect.stringMatching(/^tsv_[A-Za-z0-9_-]{43}$/),
      },
    ]);
    const code = await codeRow(owner);
    expect(code).toMatchObject({
      token_fingerprint: expected.fingerprint,
      apns_environment: "sandbox",
      topic,
    });
    isNow(code?.expires_at, 600_000);
    isNow(code?.created_at);
    isNow(stored?.updated_at);
    expect(observed.steps[1]).toBe(`installation device:${owner.enrolled.installation_id}`);
    const limited = await rateLimitKeyOf(expected.fingerprint);
    expect(observed.steps[2]).toBe(`token device-token:${limited}`);

    // A new nonce for the same token, and the same fingerprint.
    await register(version, owner, { token });
    const again = await row(owner);
    expect(again?.apns_token_ciphertext).not.toBe(expected.ciphertext);
    expect(again?.token_fingerprint).toBe(expected.fingerprint);
  });

  it("keeps the verification only for the same token, environment, and topic", async () => {
    const owner = await enrollNewDevice();
    const token = newToken();
    await register(version, owner, { token });
    const verified = await confirm(version, owner, pushes[0]?.code ?? "");
    expect(JSON.parse(verified.text)).toEqual({
      device_id: (await row(owner))?.id,
      state: "active",
      verified: true,
    });
    isNow((await row(owner))?.verified_at);
    expect(await codeRow(owner)).toBeNull();

    observed.steps = [];
    const same = JSON.parse((await register(version, owner, { token })).text);
    expect(same).toMatchObject({ verified: true, verification_sent: false });
    // A verified token must not use up the pushes that its owner may need later.
    expect(observed.steps.filter((step) => step.startsWith("token"))).toEqual([]);
    for (const [input, bindings] of [
      [{ token, environment: "production" }, {}],
      [{ token }, {}],
      [{ token, topic: "other.topic" }, { APNS_TOPICS: "other.topic" }],
      [{ token: newToken(), topic: "other.topic" }, { APNS_TOPICS: "other.topic" }],
    ] as const) {
      await run(
        "UPDATE devices SET verified_at = 5 WHERE installation_id = ?1",
        owner.enrolled.installation_id,
      );
      const changed = JSON.parse((await register(version, owner, input, {}, bindings)).text);
      expect(changed).toMatchObject({ verified: false, verification_sent: true });
    }
  });

  it("keeps a pause, reactivates an invalidated device, and follows the signed setting", async () => {
    const owner = await enrollNewDevice();
    const token = newToken();
    const state = async (enabled?: boolean) =>
      JSON.parse((await register(version, owner, { token, enabled })).text).state;

    expect(await state(false)).toBe("disabled_by_user");
    expect(await state()).toBe("disabled_by_user");
    expect(await state(true)).toBe("active");
    await run(
      "UPDATE devices SET state = 'invalidated' WHERE installation_id = ?1",
      owner.enrolled.installation_id,
    );
    expect(await state()).toBe("active");
  });

  it("moves a token to the installation that proves it and leaves the rest", async () => {
    const [owner, thief, other] = [
      await enrollNewDevice(),
      await enrollNewDevice(),
      await enrollNewDevice(),
    ];
    const token = newToken();
    await register(version, owner, { token });
    await confirm(version, owner, pushes[0]?.code ?? "");
    await register(version, other, { token, environment: "production" });
    await confirm(version, other, pushes[1]?.code ?? "");
    await register(version, thief, { token });

    const wrong = await confirm(version, thief, `tsv_${"A".repeat(43)}`);
    expect(wrong.status).toBe(422);
    expect((await row(owner))?.verified_at).not.toBeNull();
    // The owner of another code cannot use it for this device either.
    expect((await confirm(version, other, pushes[2]?.code ?? "")).status).toBe(422);

    expect((await confirm(version, thief, pushes[2]?.code ?? "")).status).toBe(200);
    expect((await row(owner))?.verified_at).toBeNull();
    expect((await row(other))?.verified_at).not.toBeNull();
  });

  it.each([
    ["expired", "UPDATE device_verifications SET expires_at = 1 WHERE device_id = ?1"],
    ["for another token", "UPDATE devices SET token_fingerprint = 'f1.x' WHERE id = ?1"],
    ["for another environment", "UPDATE devices SET apns_environment = 'production' WHERE id = ?1"],
    ["for another topic", "UPDATE devices SET topic = 'x' WHERE id = ?1"],
  ])("refuses a code that is %s and removes it", async (_, sql) => {
    const [owner, holder] = [await enrollNewDevice(), await enrollNewDevice()];
    await register(version, owner);
    await run(sql, (await row(owner))?.id);
    // A row with the same token now must stay verified.
    const now = await row(owner);
    await register(version, holder);
    await run(
      `UPDATE devices SET token_fingerprint = ?2, apns_environment = ?3, topic = ?4, verified_at = 5
       WHERE installation_id = ?1`,
      holder.enrolled.installation_id,
      now?.token_fingerprint,
      now?.apns_environment,
      now?.topic,
    );

    expect((await confirm(version, owner, pushes[0]?.code ?? "")).status).toBe(422);
    expect((await row(owner))?.verified_at).toBeNull();
    expect((await row(holder))?.verified_at).toBe(5);
    expect(await codeRow(owner)).toBeNull();
    // The holder's token would otherwise keep other tests' rows from being verified.
    await run("DELETE FROM device_verifications WHERE device_id = ?1", (await row(holder))?.id);
    await run("DELETE FROM devices WHERE installation_id = ?1", holder.enrolled.installation_id);
  });

  const revoke = "UPDATE installations SET revoked_at = 1 WHERE id = ?1";
  const disable = `UPDATE notification_accounts SET state = 'disabled'
    WHERE id = (SELECT account_id FROM installations WHERE id = ?1)`;
  it.each([revoke, disable])("changes nothing after %s", async (sql) => {
    const owner = await enrollNewDevice();
    await register(version, owner);
    const before = await row(owner);
    observed.beforeWrite = () => run(sql, owner.enrolled.installation_id);

    const response = await register(version, owner);

    expect(response.status).toBe(401);
    expect(JSON.parse(response.text).detail).toBe("The installation is not active.");
    expect(await row(owner)).toEqual(before);
    expect(pushes).toHaveLength(1);
  });

  it.each([revoke, disable])("does not verify if %s runs after the lookup", async (sql) => {
    const owner = await enrollNewDevice();
    await register(version, owner);
    const DB = {
      prepare: env.DB.prepare.bind(env.DB),
      batch: async (statements: D1PreparedStatement[]) => {
        await run(sql, owner.enrolled.installation_id);
        return env.DB.batch(statements);
      },
    };
    const path = `/v1/devices/${owner.enrolled.installation_id}/verification`;
    const options = { headers: bearer(owner), body: { code: pushes[0]?.code }, bindings: { DB } };

    expect((await send(version, "POST", path, options)).status).toBe(422);
    expect((await row(owner))?.verified_at).toBeNull();
  });

  it.each(["first", "last"])("encrypts with the current key, listed %s", async (place) => {
    const owner = await enrollNewDevice();
    const old = JSON.parse(env.DEVICE_TOKEN_KEYS).keys["test-1"] as string;
    const checks = JSON.parse(env.DEVICE_TOKEN_KEY_CHECKS);
    const bytes = crypto.getRandomValues(new Uint8Array(32));
    const added = btoa(String.fromCharCode(...bytes));
    const keys = place === "first" ? { new: added, "test-1": old } : { "test-1": old, new: added };
    const bindings = {
      ...env,
      DEVICE_TOKEN_KEYS: JSON.stringify({ current: "new", keys }),
      DEVICE_TOKEN_KEY_CHECKS: JSON.stringify({
        ...checks,
        keys: { ...checks.keys, new: await keyCheckValue(bytes) },
      }),
    };
    const token = newToken();

    // Only the key settings, because the limiters come from `send`.
    const { DEVICE_TOKEN_KEYS, DEVICE_TOKEN_KEY_CHECKS } = bindings;
    const settings = { DEVICE_TOKEN_KEYS, DEVICE_TOKEN_KEY_CHECKS };
    expect((await register(version, owner, { token }, {}, settings)).status).toBe(200);
    const stored = await row(owner);
    expect(stored?.apns_token_ciphertext).toMatch(/^v1\.new\./);
    const opened = await openDeviceToken(await loadDeviceTokenKeys(bindings), {
      ciphertext: String(stored?.apns_token_ciphertext),
      fingerprint: String(stored?.token_fingerprint),
      installationId: owner.enrolled.installation_id,
      apnsEnvironment: "sandbox",
      topic,
    });
    expect(opened).toBe(token);
  });

  it.each([revoke, disable])("neither verifies nor pauses after %s", async (sql) => {
    const owner = await enrollNewDevice();
    await register(version, owner);
    const before = await row(owner);
    observed.beforeWrite = () => run(sql, owner.enrolled.installation_id);
    const path = `/v1/devices/${owner.enrolled.installation_id}`;

    expect((await confirm(version, owner, pushes[0]?.code ?? "")).status).toBe(404);
    await run(
      "UPDATE installations SET revoked_at = NULL WHERE id = ?1",
      owner.enrolled.installation_id,
    );
    await run(
      `UPDATE notification_accounts SET state = 'active' WHERE id = ?1`,
      owner.enrolled.account_id,
    );
    expect((await send(version, "DELETE", path, { headers: bearer(owner) })).status).toBe(404);
    expect(await row(owner)).toEqual(before);
  });

  it("does not bind the code to a token that another request registered meanwhile", async () => {
    const owner = await enrollNewDevice();
    // The token limiter runs between the check and the write.
    const bindings = {
      TOKEN_RATE_LIMITER: {
        limit: async () => {
          await run(
            "UPDATE devices SET token_fingerprint = 'f1.other' WHERE installation_id = ?1",
            owner.enrolled.installation_id,
          );
          return { success: true };
        },
      },
    };

    const response = await register(version, owner, {}, {}, bindings);

    expect(JSON.parse(response.text).verification_sent).toBe(false);
    expect(pushes).toHaveLength(0);
    expect(await codeRow(owner)).toBeNull();
  });

  it("registers without a push at the limit of the token and keeps the earlier code", async () => {
    const owner = await enrollNewDevice();
    const token = newToken();
    await register(version, owner, { token });
    const code = await codeRow(owner);
    const bindings = { TOKEN_RATE_LIMITER: { limit: async () => ({ success: false }) } };

    const response = await register(version, owner, { token }, {}, bindings);

    expect(response.status).toBe(200);
    expect(JSON.parse(response.text).verification_sent).toBe(false);
    expect(await codeRow(owner)).toEqual(code);
  });

  it("reports a push that was not sent and hides why one failed", async () => {
    const owner = await enrollNewDevice();
    observed.sendCode = async () => false;
    expect(JSON.parse((await register(version, owner)).text).verification_sent).toBe(false);
    observed.sendCode = async () => {
      throw new Error("secret-token");
    };
    const failed = await register(version, owner);
    expect(failed.status).toBe(500);
    expect(failed.text).not.toContain("secret-token");
  });

  it("pauses only the caller's device", async () => {
    const [owner, other] = [await enrollNewDevice(), await enrollNewDevice()];
    await register(version, owner);
    await register(version, other);
    const pause = (id: string) =>
      send(version, "DELETE", `/v1/devices/${id}`, { headers: bearer(owner) });

    expect((await pause(other.enrolled.installation_id)).status).toBe(404);
    expect((await pause("x")).status).toBe(422);
    expect((await pause(owner.enrolled.installation_id)).status).toBe(204);
    expect(await row(owner)).toMatchObject({ state: "disabled_by_user" });
    isNow((await row(owner))?.updated_at);
    expect(await row(other)).toMatchObject({ state: "active" });
  });
});

describe("Device requests in Swift", () => {
  const keys = JSON.parse(env.DEVICE_TOKEN_KEYS) as { keys: Record<string, string> };
  const checks = JSON.parse(env.DEVICE_TOKEN_KEY_CHECKS) as {
    fingerprint: string;
    keys: Record<string, string>;
  };
  const key = keys.keys["test-1"];
  const production = (enabled?: string) => ({
    APP_ATTEST_POLICY: JSON.stringify({
      mode: "required",
      appId: "TESTTEAM01.com.example",
      environment: "production",
    }),
    PUBLIC_DELIVERY_ENABLED: enabled,
  });
  it.each<[string, Input, object, object, number]>([
    ["a token of 15 bytes", { token: "ab".repeat(15) }, {}, {}, 422],
    ["a token of 16 bytes", { token: "ab".repeat(16) }, {}, {}, 200],
    ["a token of 128 bytes", { token: "aB".repeat(128) }, {}, {}, 200],
    ["a token of 129 bytes", { token: "ab".repeat(129) }, {}, {}, 422],
    ["an odd token", { token: `${"ab".repeat(16)}a` }, {}, {}, 422],
    ["a token with a newline", {}, { apns_token: `${"ab".repeat(16)}\n` }, {}, 422],
    ["a token that is not hexadecimal", {}, { apns_token: "g".repeat(64) }, {}, 422],
    ["another token than signed", {}, { apns_token: "ab".repeat(32) }, {}, 401],
    ["another environment than signed", {}, { apns_environment: "production" }, {}, 401],
    ["another setting than signed", {}, { enabled: true }, {}, 401],
    ["no setting where one was signed", { enabled: true }, { enabled: undefined }, {}, 401],
    ["a null setting", {}, { enabled: null }, {}, 422],
    ["a text setting", {}, { enabled: "true" }, {}, 422],
    ["an unknown environment", {}, { apns_environment: "Sandbox" }, {}, 422],
    ["another topic", {}, { topic: "x" }, {}, 422],
    ["a long topic", {}, { topic: "x".repeat(256) }, {}, 422],
    ["an empty configured topic", { topic: "" }, {}, { APNS_TOPICS: "" }, 422],
    ["two configured topics", { topic: "a,b" }, {}, { APNS_TOPICS: "a,b" }, 422],
    ["a paused delivery", {}, {}, { PUBLIC_TRIAL: true }, 503],
    ["no topic", {}, { topic: undefined }, {}, 422],
    ["a ring without the current key", {}, {}, ring({ current: "x" }), 500],
    ["an inherited current key", {}, {}, ring({ current: "constructor" }), 500],
    ["a key without a check", {}, {}, ring({ keys: { ...keys.keys, old: key } }), 500],
    ["a short key", {}, {}, ring({ keys: { "test-1": "AAAA" } }), 500],
    ["an unreadable ring", {}, {}, { DEVICE_TOKEN_KEYS: "{" }, 500],
    ["a missing ring", {}, {}, { DEVICE_TOKEN_KEYS: undefined }, 500],
    ["a missing fingerprint key", {}, {}, { DEVICE_TOKEN_FINGERPRINT_KEY: undefined }, 500],
    ["another fingerprint key", {}, {}, { DEVICE_TOKEN_FINGERPRINT_KEY: key }, 500],
    [
      "one key for both purposes",
      {},
      {},
      {
        DEVICE_TOKEN_FINGERPRINT_KEY: key,
        DEVICE_TOKEN_KEY_CHECKS: JSON.stringify({ ...checks, fingerprint: checks.keys["test-1"] }),
      },
      500,
    ],
    [
      "an old key with its check",
      {},
      {},
      {
        ...ring({ keys: { ...keys.keys, old: key } }),
        DEVICE_TOKEN_KEY_CHECKS: JSON.stringify({
          ...checks,
          keys: { ...checks.keys, old: checks.keys["test-1"] },
        }),
      },
      200,
    ],
  ])("treats %s like the TypeScript version", async (_, input, change, bindings, status) => {
    const owner = await enrollNewDevice();
    const [ts, swift] = [
      await register("typescript", owner, input, change, bindings),
      await register("swift", owner, input, change, bindings),
    ].map(({ status, text, headers }) => ({
      status,
      body: { ...JSON.parse(text), request_id: "" },
      retry: headers["retry-after" as keyof typeof headers],
    }));

    expect(ts?.status).toBe(status);
    expectSame(swift, ts, { device: ts?.body.device_id });
  });

  function ring(change: object) {
    return { DEVICE_TOKEN_KEYS: JSON.stringify({ current: "test-1", ...keys, ...change }) };
  }

  it.each([
    [undefined, 503],
    ["false", 503],
    ["true", 200],
  ])("in production with the delivery switch %s answers %i", async (enabled, status) => {
    const owner = await enrollNewDevice();
    const id = owner.enrolled.installation_id;
    await run("UPDATE installations SET attestation_state = 'verified' WHERE id = ?1", id);
    await run(
      `INSERT INTO installation_attestations
       VALUES (?1, ?2, 'p', 0, 'TESTTEAM01.com.example', 'production', 'ar1.x')`,
      id,
      crypto.randomUUID().replaceAll("-", "").padEnd(43, "0"),
    );
    for (const version of versions) {
      const response = await register(version, owner, {}, {}, production(enabled));
      expect(response.status).toBe(status);
      if (status === 503) expect(response.headers).toMatchObject({ "retry-after": "900" });
    }
  });

  it("signs one APNs JWT for several pushes", async () => {
    const authorizations: (string | null)[] = [];
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      authorizations.push(new Request(input, init).headers.get("authorization"));
      return new Response(null, { status: 200 });
    });
    const bindings = { ...env, APNS_PROVIDER_KEYS: (await signingConfiguration()).json };
    for (let count = 0; count < 2; count++) {
      const owner = await enrollNewDevice();
      const id = owner.enrolled.installation_id;
      const [challenge, token] = [await challengeFor("device"), newToken()];
      const device = { apnsEnvironment: "sandbox", topic, apnsToken: token };
      const body = {
        apns_token: token,
        apns_environment: "sandbox",
        topic,
        challenge,
        signature: await owner.device.sign(deviceMessage(challenge, id, device)),
      };
      const request = new Request(`https://notification.test/v1/devices/${id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json", ...bearer(owner) },
        body: JSON.stringify(body),
      });
      const response = await swiftEntry.fetch(
        request as never,
        bindings as Env,
        createExecutionContext(),
      );
      expect(await response.json()).toMatchObject({ verification_sent: true });
    }
    fetch.mockRestore();

    expect(authorizations).toHaveLength(2);
    expect(authorizations[0]).toMatch(/^bearer /i);
    expect(authorizations[1]).toBe(authorizations[0]);
  });

  it.each<[string, string, unknown?]>([
    ["PUT", "/v1/devices/"],
    ["PUT", "/v1/devices/a/b"],
    ["PUT", "/v1/devices/x", {}],
    ["PUT", "/v1/devices/x"],
    ["GET", "/v1/devices/x"],
    ["POST", "/v1/devices/x"],
    ["POST", "/v1/devices//verification", {}],
    ["POST", "/v1/devices/x/verification", { code: "c" }],
    ["POST", "/v1/devices/x/verification/", { code: "c" }],
    ["DELETE", "/v1/devices/x/verification"],
    ["DELETE", "/v1/devices/"],
  ])("answers %s %s like the TypeScript version", async (method, path, body) => {
    const owner = await enrollNewDevice();
    const [ts, swift] = [
      await send("typescript", method, path, { headers: bearer(owner), body }),
      await send("swift", method, path, { headers: bearer(owner), body }),
    ];
    expectSame(swift, ts);
  });

  it.each([{}, { code: 1 }, { code: "" }, { code: "c".repeat(64) }, { code: "c".repeat(65) }])(
    "treats the code %j like the TypeScript version",
    async (body) => {
      const owner = await enrollNewDevice();
      await register("typescript", owner);
      const path = `/v1/devices/${owner.enrolled.installation_id}/verification`;
      observed.steps = [];
      const [ts, swift] = [
        await send("typescript", "POST", path, { headers: bearer(owner), body }),
        await send("swift", "POST", path, { headers: bearer(owner), body }),
      ];
      expectSame(swift, ts);
      const half = observed.steps.length / 2;
      expectSame(observed.steps.slice(half), observed.steps.slice(0, half), {
        session: (
          await env.DB.prepare("SELECT id FROM sessions WHERE installation_id = ?1")
            .bind(owner.enrolled.installation_id)
            .first<{ id: string }>()
        )?.id,
      });
    },
  );
});
