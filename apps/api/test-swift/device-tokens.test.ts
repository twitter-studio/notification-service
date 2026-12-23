import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  type DeviceTokenBinding,
  keyCheckValue,
  loadDeviceTokenKeys,
  sealDeviceToken,
} from "../src/security/device-token";
import { deviceMessage } from "../src/security/installation-key";
import { enrollNewDevice } from "../test/helpers/api";
import { topic, withDevice } from "./support/device";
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

// The keys in vitest.config.ts. Python and Node.js independently computed the fingerprint and the
// ciphertext below from them. Changing an encoding would invalidate what the database stores.
const ring = JSON.parse(env.DEVICE_TOKEN_KEYS) as { keys: Record<string, string> };
const KEY_1 = ring.keys["test-1"] ?? "";
const KEY_2 = "ICEiIyQlJicoKSorLC0uLzAxMjM0NTY3ODk6Ozw9Pj8=";
const CHECK_2 = "5d0c4d5683213666";
const FINGERPRINT_KEY = env.DEVICE_TOKEN_FINGERPRINT_KEY;
const TOKEN = "a".repeat(64);
const KNOWN_FINGERPRINT = "f1.KKAm1CexCGaJ8AsGlz9d7udthnmGYit6XxR5DNrl8LA";
/** `TOKEN` for the installation `installation-kat`, sandbox, and `LEGACY_TOPIC`, under `test-1`. */
const KNOWN_CIPHERTEXT =
  "v1.test-1.AQIDBAUGBwgJCgsM.ZIs7tI31kectwwImcXKLSSMigJ_2DDGkwD6YRf_XF6Tlhfq-D9SN_tHN24Skupk8_5cugbX4VxBXHG2sDmBVbTFRx9XmMt7YoqPmOwr23Z8";
const LEGACY_TOPIC = "com.twitter-studio.Tweetbot";

type Row = Record<string, string | number | null>;
const rowOf = (owner: Owner) =>
  env.DB.prepare("SELECT * FROM devices WHERE installation_id = ?1")
    .bind(owner.enrolled.installation_id)
    .first<Row>();
const usedChallenges = async () =>
  (await env.DB.prepare("SELECT count(*) AS n FROM used_challenges").first<{ n: number }>())?.n;
const bindingOf = (owner: Owner, change: Partial<DeviceTokenBinding> = {}) => ({
  installationId: owner.enrolled.installation_id,
  apnsEnvironment: "sandbox" as const,
  topic,
  ...change,
});
const store = (deviceId: string, ciphertext: string) =>
  run("UPDATE devices SET apns_token_ciphertext = ?2 WHERE id = ?1", deviceId, ciphertext);

let logs = "";
let pushed: string[] = [];
beforeEach(() => {
  resetObserved();
  logs = "";
  pushed = [];
  for (const level of ["log", "info", "error"] as const)
    vi.spyOn(console, level).mockImplementation((...values) => {
      logs += values.map((value) => (typeof value === "string" ? value : JSON.stringify(value)));
    });
  observed.push = async (target) => {
    pushed.push(target.apnsToken);
    return { kind: "sent" };
  };
});

/** Submits a new event for the account and returns the tokens that the relay pushed to. */
async function deliver(version: Version, owner: Owner, bindings: object = {}) {
  logs = "";
  pushed = [];
  const response = await send(version, "POST", "/v1/notifications", {
    headers: { Authorization: `Bearer ${owner.enrolled.relay_secret}` },
    body: {
      event_id: `event-${crypto.randomUUID()}`,
      type: "mention",
      route_id: "3b241101-e2bb-4255-8caf-4136c566a962",
      post_id: "1234567890123456789",
      occurred_at: new Date().toISOString(),
    },
    bindings,
  });
  return { status: response.status, pushed, logs, text: response.text };
}
const delivered = (token: string) => expect.objectContaining({ status: 202, pushed: [token] });
/** The relay accepted the event, but could not read the only token. */
const unreadable = expect.objectContaining({
  status: 202,
  pushed: [],
  logs: expect.stringContaining('"unreadable":1'),
});

/** Registers a token for the installation. Copied from `register` in devices.test.ts. */
async function register(version: Version, owner: Owner, token: string, bindings: object = {}) {
  const id = owner.enrolled.installation_id;
  const challenge = await challengeFor("device");
  const signature = await owner.device.sign(
    deviceMessage(challenge, id, {
      apnsEnvironment: "sandbox",
      topic,
      apnsToken: token.toLowerCase(),
      enabled: undefined,
    }),
  );
  const body = { apns_token: token, apns_environment: "sandbox", topic, challenge, signature };
  return send(version, "PUT", `/v1/devices/${id}`, { headers: bearer(owner), body, bindings });
}

/** A second key for the ring, and the settings for each stage of a rotation. */
async function secondKey() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const added = btoa(String.fromCharCode(...bytes));
  const checks = JSON.parse(env.DEVICE_TOKEN_KEY_CHECKS);
  const DEVICE_TOKEN_KEY_CHECKS = JSON.stringify({
    ...checks,
    keys: { ...checks.keys, new: await keyCheckValue(bytes) },
  });
  const settings = (current: string, ...ids: string[]) => ({
    DEVICE_TOKEN_KEY_CHECKS,
    DEVICE_TOKEN_KEYS: JSON.stringify({
      current,
      keys: Object.fromEntries(ids.map((id) => [id, id === "new" ? added : KEY_1])),
    }),
  });
  return { added, settings };
}

const flip = (text: string) => `${text.slice(0, 2)}${text[2] === "A" ? "B" : "A"}${text.slice(3)}`;
const b64u = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");

describe.each(versions)("Stored APNs tokens in %s", (version) => {
  it("stores the known fingerprint of a known token", async () => {
    const owner = await enrollNewDevice();

    try {
      expect((await register(version, owner, TOKEN)).status).toBe(200);
      const upper = await enrollNewDevice();
      expect((await register(version, upper, TOKEN.toUpperCase())).status).toBe(200);

      expect((await rowOf(owner))?.token_fingerprint).toBe(KNOWN_FINGERPRINT);
      expect((await rowOf(upper))?.token_fingerprint).toBe(KNOWN_FINGERPRINT);
      expect((await rowOf(owner))?.apns_token_ciphertext).toMatch(
        /^v1\.test-1\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{107}$/,
      );
    } finally {
      // Another test that verified this token would collide with these rows.
      await run("DELETE FROM device_verifications WHERE token_fingerprint = ?1", KNOWN_FINGERPRINT);
      await run("DELETE FROM devices WHERE token_fingerprint = ?1", KNOWN_FINGERPRINT);
    }
  });

  it("delivers to a known ciphertext, and only for the topic that it was encrypted for", async () => {
    const owner = await enrollNewDevice();
    const id = owner.enrolled.installation_id;
    // The ciphertext names this installation. Sessions refer to the row, and delivery needs none.
    await run("DELETE FROM sessions WHERE installation_id = ?1", id);
    await run("UPDATE installations SET id = 'installation-kat' WHERE id = ?1", id);

    try {
      await run(
        `INSERT INTO devices
           (id, installation_id, apns_token_ciphertext, token_fingerprint, apns_environment, topic, verified_at)
         VALUES (?1, 'installation-kat', ?2, ?3, 'sandbox', ?4, 5)`,
        crypto.randomUUID(),
        KNOWN_CIPHERTEXT,
        KNOWN_FINGERPRINT,
        LEGACY_TOPIC,
      );
      expect(await deliver(version, owner, { APNS_TOPICS: LEGACY_TOPIC })).toEqual(
        delivered(TOKEN),
      );

      // The same row under the configured topic. Only the topic in the additional data differs.
      await run("UPDATE devices SET topic = ?1 WHERE installation_id = 'installation-kat'", topic);
      expect(await deliver(version, owner)).toEqual(unreadable);
      expect(logs).not.toContain(TOKEN);
    } finally {
      await run("DELETE FROM devices WHERE installation_id = 'installation-kat'");
      await run("UPDATE installations SET id = ?1 WHERE id = 'installation-kat'", id);
    }
  });

  it("does not deliver to a ciphertext moved to another installation with its fingerprint", async () => {
    const [from, to] = [await withDevice(), await withDevice()];
    expect(await deliver(version, to.owner)).toEqual(delivered(to.token));
    const moved = await rowOf(from.owner);
    // Two verified rows cannot hold the same fingerprint.
    await run("DELETE FROM devices WHERE id = ?1", from.deviceId);
    await run(
      "UPDATE devices SET apns_token_ciphertext = ?2, token_fingerprint = ?3 WHERE id = ?1",
      to.deviceId,
      moved?.apns_token_ciphertext,
      moved?.token_fingerprint,
    );

    expect(await deliver(version, to.owner)).toEqual(unreadable);

    expect(logs).not.toContain(from.token);
    expect(logs).not.toContain(String(moved?.apns_token_ciphertext));
  });

  it("does not deliver to a ciphertext whose row names another environment", async () => {
    const { owner, token, deviceId } = await withDevice();
    await run("UPDATE devices SET apns_environment = 'production' WHERE id = ?1", deviceId);

    expect(await deliver(version, owner)).toEqual(unreadable);

    await run("UPDATE devices SET apns_environment = 'sandbox' WHERE id = ?1", deviceId);
    expect(await deliver(version, owner)).toEqual(delivered(token));
  });

  // Delivery reads only rows of the configured topic, and decrypts for that topic. So a ciphertext
  // for another topic stands in for a row whose topic changed.
  it.each<[string, (owner: Owner) => Partial<DeviceTokenBinding>]>([
    ["another topic", () => ({ topic: "other.topic" })],
    ["another environment", () => ({ apnsEnvironment: "production" })],
    ["another installation", () => ({ installationId: crypto.randomUUID() })],
    ["this device", () => ({})],
  ])("delivers to a ciphertext encrypted for %s only if it is this device", async (name, other) => {
    const { owner, token, deviceId } = await withDevice();
    const keys = await loadDeviceTokenKeys(env);
    const sealed = await sealDeviceToken(keys, token, bindingOf(owner, other(owner)));
    await store(deviceId, sealed.ciphertext);

    expect(await deliver(version, owner)).toEqual(
      name === "this device" ? delivered(token) : unreadable,
    );
  });

  it("does not deliver to a ciphertext made with the key for another purpose", async () => {
    const { owner, token, deviceId, fingerprint } = await withDevice();
    const key = await crypto.subtle.importKey(
      "raw",
      Uint8Array.from(atob(KEY_1), (c) => c.charCodeAt(0)),
      "AES-GCM",
      false,
      ["encrypt"],
    );
    const iv = new Uint8Array(12);
    const body = new Uint8Array(
      await crypto.subtle.encrypt(
        { name: "AES-GCM", iv, additionalData: new TextEncoder().encode("other-purpose") },
        key,
        new TextEncoder().encode(token),
      ),
    );
    await store(deviceId, `v1.test-1.${b64u(iv)}.${b64u(body)}`);

    expect(await deliver(version, owner)).toEqual(unreadable);

    expect((await rowOf(owner))?.token_fingerprint).toBe(fingerprint);
    expect(logs).not.toContain(token);
  });

  it.each<[string, (nonce: string, body: string) => string]>([
    ["a changed nonce", (nonce, body) => `${flip(nonce)}.${body}`],
    ["a changed body", (nonce, body) => `${nonce}.${flip(body)}`],
    ["a nonce that is too long", (nonce, body) => `${nonce}AAAA.${body}`],
    ["a space in the body", (nonce, body) => `${nonce}.${body.slice(0, 10)} ${body.slice(10)}`],
  ])("does not deliver to a ciphertext with %s", async (_, change) => {
    const { owner, token, deviceId } = await withDevice();
    const real = String((await rowOf(owner))?.apns_token_ciphertext);
    const [, keyId, nonce = "", body = ""] = real.split(".");
    const broken = `v1.${keyId}.${change(nonce, body)}`;
    expect(broken).not.toBe(real);
    await store(deviceId, broken);
    const before = await rowOf(owner);

    expect(await deliver(version, owner)).toEqual(unreadable);

    expect(await rowOf(owner)).toEqual(before);
    for (const secret of [token, real, broken, nonce, body]) expect(logs).not.toContain(secret);
    await store(deviceId, real);
    expect(await deliver(version, owner)).toEqual(delivered(token));
  });

  it("reads tokens of the earlier key after the new key became current, and writes with the new one", async () => {
    const { added, settings } = await secondKey();
    const switched = settings("new", "test-1", "new");
    const old = await withDevice();

    expect(await deliver(version, old.owner, switched)).toEqual(delivered(old.token));

    const owner = await enrollNewDevice();
    expect((await register(version, owner, old.token, switched)).status).toBe(200);
    const stored = await rowOf(owner);
    expect(stored?.apns_token_ciphertext).toMatch(/^v1\.new\./);
    expect(stored?.token_fingerprint).toBe(old.fingerprint);
    await run("UPDATE devices SET verified_at = NULL WHERE id = ?1", old.deviceId);
    await run("UPDATE devices SET verified_at = 5 WHERE id = ?1", stored?.id);
    expect(await deliver(version, owner, switched)).toEqual(delivered(old.token));
    for (const key of [added, KEY_1, FINGERPRINT_KEY]) expect(logs).not.toContain(key);
  });

  it("reads tokens of an added key before it becomes current", async () => {
    const { settings } = await secondKey();
    const { owner, token, deviceId } = await withDevice();
    const keys = await loadDeviceTokenKeys({ ...env, ...settings("new", "test-1", "new") });
    const sealed = await sealDeviceToken(keys, token, bindingOf(owner));
    expect(sealed.ciphertext).toMatch(/^v1\.new\./);
    await store(deviceId, sealed.ciphertext);

    expect(await deliver(version, owner, settings("test-1", "test-1", "new"))).toEqual(
      delivered(token),
    );
    // The settings without the added key cannot read it.
    expect(await deliver(version, owner)).toEqual(unreadable);
  });

  it("cannot read tokens of a key that was removed from the ring", async () => {
    const { settings } = await secondKey();
    const { owner, token } = await withDevice();
    expect(String((await rowOf(owner))?.apns_token_ciphertext)).toMatch(/^v1\.test-1\./);
    const before = await rowOf(owner);

    expect(await deliver(version, owner, settings("new", "new"))).toEqual(unreadable);

    expect(await rowOf(owner)).toEqual(before);
    expect(await deliver(version, owner, settings("new", "test-1", "new"))).toEqual(
      delivered(token),
    );
  });

  const keys = (value: object) => ({ DEVICE_TOKEN_KEYS: JSON.stringify(value) });
  const short = "AAAAA=";
  it.each<[string, object]>([
    ["an invalid key ID", keys({ current: "bad.id", keys: { "bad.id": KEY_1 } })],
    [
      "an invalid ID of a key that is not current",
      keys({ current: "test-1", keys: { "test-1": KEY_1, "bad.id": KEY_2 } }),
    ],
    ["a key that does not match its check", keys({ current: "test-1", keys: { "test-1": KEY_2 } })],
    ["a fingerprint key that is not Base64", { DEVICE_TOKEN_FINGERPRINT_KEY: "not base64!" }],
    ["a fingerprint key of the wrong length", { DEVICE_TOKEN_FINGERPRINT_KEY: short }],
    ["a fingerprint key that does not match its check", { DEVICE_TOKEN_FINGERPRINT_KEY: KEY_2 }],
    ["a current key named toString", keys({ current: "toString", keys: { "test-1": KEY_1 } })],
    ["a current key named __proto__", keys({ current: "__proto__", keys: { "test-1": KEY_1 } })],
  ])("refuses to register a token with %s in the key settings", async (_, settings) => {
    const owner = await enrollNewDevice();
    const token = TOKEN.replaceAll("a", "c");
    const before = await usedChallenges();
    logs = "";

    const response = await register(version, owner, token, settings);

    expect(response.status).toBe(500);
    expect(JSON.parse(response.text)).toEqual({
      type: "about:blank",
      title: "Internal Server Error",
      status: 500,
      request_id: "<request id>",
    });
    expect(await rowOf(owner)).toBeNull();
    expect(await usedChallenges()).toBe(before);
    expect(logs).not.toBe("");
    for (const secret of [KEY_1, KEY_2, FINGERPRINT_KEY, short, "not base64!", token])
      expect(`${logs}${response.text}`).not.toContain(secret);
    // The same request with the real settings.
    expect((await register(version, owner, token)).status).toBe(200);
  });

  // ADR-0017: "A key ID of `__proto__` in the key settings is an ordinary ID. The TypeScript version
  // ignores it." So the Swift version registers the token under that key, where TypeScript finds no
  // current key.
  (version === "swift" ? it.fails : it)(
    "refuses a current key named __proto__ that the ring lists",
    async () => {
      const owner = await enrollNewDevice();
      const checks = JSON.parse(env.DEVICE_TOKEN_KEY_CHECKS) as { fingerprint: string };
      // `JSON.stringify` would leave out a key of this name.
      const settings = {
        DEVICE_TOKEN_KEYS: `{"current":"__proto__","keys":{"test-1":"${KEY_1}","__proto__":"${KEY_2}"}}`,
        DEVICE_TOKEN_KEY_CHECKS: `{"fingerprint":"${checks.fingerprint}","keys":{"test-1":"${await keyCheckValue(
          Uint8Array.from(atob(KEY_1), (c) => c.charCodeAt(0)),
        )}","__proto__":"${CHECK_2}"}}`,
      };

      const response = await register(version, owner, TOKEN.replaceAll("a", "d"), settings);

      expect([response.status, (await rowOf(owner))?.apns_token_ciphertext]).toEqual([
        500,
        undefined,
      ]);
    },
  );
});
