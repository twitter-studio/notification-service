import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import typescript from "../src/index";
import { eventKeyOf } from "../src/notifications/payload";
import { loadDeviceTokenKeys } from "../src/security/device-token";
import { fromBase64Url } from "../src/security/encoding";
import { signingConfiguration } from "../test/helpers/apns";
import { topic, withDevice } from "./support/device";
import swift from "./support/entry";
import { expectSame } from "./support/recorded";
import { bearer, type Owner, run, versions } from "./support/versions";

// Runs both complete Workers. Only APNs, the queue, and the rate limits are replaced.
const workers = { typescript, swift };
type Version = keyof typeof workers;
type Respond = (request: Request) => Promise<Response> | Response;

let respond: Respond = () => new Response();
let requests: Request[] = [];
let logs: string[] = [];
let queued: { body: Record<string, unknown>; options: unknown }[] = [];
let sendToQueue = async () => {};
// The TypeScript client keeps the first fetch that it sees, so replace it once.
beforeAll(() => {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    requests.push(request.clone() as Request);
    return respond(request);
  });
});
afterAll(() => {
  vi.restoreAllMocks();
});
beforeEach(() => {
  respond = () => new Response();
  sendToQueue = async () => {};
  vi.spyOn(Math, "random").mockReturnValue(0.55);
  for (const level of ["log", "info", "error"] as const)
    vi.spyOn(console, level).mockImplementation((value) => {
      logs.push(`${level} ${typeof value === "string" ? value : JSON.stringify(value)}`);
    });
});

const allow = { limit: async () => ({ success: true }) };
const bindings = (change: object = {}) =>
  ({
    ...env,
    AUTH_RATE_LIMITER: allow,
    CLIENT_RATE_LIMITER: allow,
    INSTALLATION_RATE_LIMITER: allow,
    RELAY_RATE_LIMITER: allow,
    TOKEN_RATE_LIMITER: allow,
    APNS_RETRIES: {
      sendBatch() {},
      async send(body: Record<string, unknown>, options: { delaySeconds?: number }) {
        await sendToQueue();
        queued.push({ body: structuredClone(body), options: options.delaySeconds });
      },
    },
    ...change,
  }) as unknown as Env;

/** What a request to APNs contains, without the parts that are random. */
async function describeRequest(request: Request) {
  const headers = Object.fromEntries(request.headers);
  const {
    authorization = "",
    "apns-id": id = "",
    "apns-expiration": expiration,
    ...rest
  } = headers;
  expect(id).toMatch(/^[0-9a-f-]{36}$/);
  const [header = "", claims = "", signature = ""] = authorization
    .replace("bearer ", "")
    .split(".");
  const decode = (part: string) => new TextDecoder().decode(fromBase64Url(part));
  const { iat, ...claim } = JSON.parse(decode(claims));
  return {
    url: request.url,
    method: request.method,
    redirect: request.redirect,
    headers: rest,
    scheme: authorization.slice(0, 7),
    header: decode(header),
    claim,
    signature: signature.length,
    age: Math.round((Date.now() / 1000 - iat) / 60),
    expiresIn: Math.round((Number(expiration) - Date.now() / 1000) / 60),
    body: await request.text(),
  };
}

async function observe(
  version: Version,
  act: (worker: (typeof workers)[Version]) => Promise<unknown>,
) {
  [requests, logs, queued] = [[], [], []];
  const result = await act(workers[version]);
  return {
    result,
    logs: logs.map((line) => line.replace(/"request_id":"[^"]+"/, '"request_id":""')),
    requests: await Promise.all(requests.map(describeRequest)),
    queued: queued.map(({ body: { apnsId, expiresAt, ...body }, options }) => {
      expect(apnsId).toMatch(/^[0-9a-f-]{36}$/);
      return { body, options, expiresIn: Math.round((Number(expiresAt) - Date.now()) / 60_000) };
    }),
  };
}

type Device = Awaited<ReturnType<typeof withDevice>>;
/** The values of a device that differ between runs. */
const randomOf = ({ owner, token, deviceId, fingerprint }: Device) => ({
  account: owner.enrolled.account_id,
  credential: owner.enrolled.relay_credential_id,
  installation: owner.enrolled.installation_id,
  device: deviceId,
  token,
  fingerprint,
});
/** Resets what an event leaves in D1, sends one, and returns everything it did. */
async function relay(version: Version, { owner, deviceId }: Device, change: object = {}) {
  const account = owner.enrolled.account_id;
  await run("DELETE FROM delivery_dedup WHERE account_id = ?1", account);
  await run("DELETE FROM relay_usage WHERE account_id = ?1", account);
  await run("UPDATE devices SET state = 'active', updated_at = 1 WHERE id = ?1", deviceId);
  const seen = await observe(version, (worker) => post(worker, owner, change));
  const row = await env.DB.prepare("SELECT state FROM devices WHERE id = ?1")
    .bind(deviceId)
    .first();
  return { ...seen, device: row };
}
async function post(worker: (typeof workers)[Version], owner: Owner, change: object) {
  const request = new Request("https://notification.test/v1/notifications", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${owner.enrolled.relay_secret}`,
    },
    body: JSON.stringify({
      event_id: "event-1",
      type: "mention",
      route_id: "3b241101-e2bb-4255-8caf-4136c566a962",
      post_id: "1234567890123456789",
      occurred_at: new Date().toISOString(),
      preview: { author: "a", excerpt: '名前 "\\/\u0001'.replace("\u0001", "") },
    }),
  });
  const context = createExecutionContext();
  const response = await worker.fetch(request as never, bindings(change), context);
  await waitOnExecutionContext(context);
  return { status: response.status, retryAfter: response.headers.get("retry-after") };
}
async function compare(change: object, device?: Device) {
  const target = device ?? (await withDevice());
  const ts = await relay("typescript", target, change);
  const sw = await relay("swift", target, change);
  // The snapshots hide random values, so check here that a queued job names this device.
  for (const { body } of sw.queued)
    expect(body).toMatchObject({
      accountId: target.owner.enrolled.account_id,
      authority: { kind: "relay", credentialId: target.owner.enrolled.relay_credential_id },
      deviceId: target.deviceId,
      fingerprint: target.fingerprint,
    });
  const eventKey = await eventKeyOf(
    await loadDeviceTokenKeys(env),
    target.owner.enrolled.account_id,
    "event-1",
  );
  for (const { headers } of sw.requests) expect(headers["apns-collapse-id"]).toBe(eventKey);
  for (const { body } of sw.queued) expect(body.eventKey).toBe(eventKey);
  expectSame(sw, ts, { ...randomOf(target), eventKey });
  return ts;
}

const broken = (...chunks: Uint8Array[]) => {
  const rest = [...chunks];
  return new ReadableStream({
    pull(controller) {
      const chunk = rest.shift();
      if (chunk) controller.enqueue(chunk);
      else controller.error(new Error("secret"));
    },
  });
};
const bytes = (text: string) => new TextEncoder().encode(text);
const reason = (name: string, more: object = {}) => JSON.stringify({ reason: name, ...more });
const named = (error: string) => Object.assign(new Error("secret"), { name: error });

describe("APNs in Swift", () => {
  it.each<[string, Respond, string, string?]>([
    ["200", () => new Response(), "sent"],
    ["200 with a body", () => new Response("x".repeat(5000)), "sent"],
    ["204", () => new Response(null, { status: 204 }), "failed"],
    ["302", () => new Response(null, { status: 302, headers: { Location: "/" } }), "failed"],
    [
      "400 for the token",
      () => new Response(reason("BadDeviceToken"), { status: 400 }),
      "invalid_token",
    ],
    [
      "400 for the topic",
      () => new Response(reason("DeviceTokenNotForTopic"), { status: 400 }),
      "failed",
    ],
    ["400 without a body", () => new Response(null, { status: 400 }), "failed"],
    ["400 with text", () => new Response("BadDeviceToken", { status: 400 }), "failed"],
    [
      "400 whose body breaks off",
      () => new Response(broken(bytes('{"reason":')), { status: 400 }),
      "failed",
    ],
    [
      "400 with 1,024 bytes",
      () => new Response(reason("BadDeviceToken").padEnd(1024), { status: 400 }),
      "invalid_token",
    ],
    [
      "400 with 1,025 bytes",
      () => new Response(reason("BadDeviceToken").padEnd(1025), { status: 400 }),
      "failed",
    ],
    [
      "400 with an invalid timestamp",
      () => new Response(reason("BadDeviceToken", { timestamp: -1 }), { status: 400 }),
      "failed",
    ],
    [
      "400 with a null timestamp",
      () => new Response(reason("BadDeviceToken", { timestamp: null }), { status: 400 }),
      "failed",
    ],
    [
      "400 for an unregistered token",
      () => new Response(reason("Unregistered", { timestamp: 5 }), { status: 400 }),
      "failed",
    ],
    [
      "410",
      () => new Response(reason("Unregistered", { timestamp: Date.now() }), { status: 410 }),
      "invalid_token",
    ],
    [
      "410 from before the registration",
      () => new Response(reason("Unregistered", { timestamp: 0 }), { status: 410 }),
      "invalid_token",
      "active",
    ],
    ["410 without a time", () => new Response(reason("Unregistered"), { status: 410 }), "failed"],
    [
      "410 for another reason",
      () => new Response(reason("ExpiredToken", { timestamp: 5 }), { status: 410 }),
      "failed",
    ],
    ["403", () => new Response(reason("ExpiredProviderToken"), { status: 403 }), "failed"],
    ["404", () => new Response(null, { status: 404 }), "failed"],
    ["413", () => new Response(null, { status: 413 }), "failed"],
    ["429", () => new Response(null, { status: 429 }), "queued"],
    ["500", () => new Response(null, { status: 500 }), "queued"],
    ["503", () => new Response("x", { status: 503 }), "queued"],
    ["599", () => new Response(null, { status: 599 }), "queued"],
    ["a transport error", () => Promise.reject(named("TypeError")), "queued"],
  ])("handles %s like the TypeScript version", async (_, answer, outcome, state) => {
    respond = answer;
    const { json } = await signingConfiguration();
    const device = await withDevice();

    const seen = await compare({ APNS_PROVIDER_KEYS: json }, device);

    expect(seen.result).toEqual({ status: 202, retryAfter: null });
    expect(seen.logs.join()).toContain(`"outcomes":{"${outcome}":1}`);
    expect(seen.logs.join()).not.toContain("secret");
    expect(seen.logs.join()).not.toContain(device.token);
    expect(seen.requests).toHaveLength(1);
    expect(seen.requests[0]).toMatchObject({
      url: `https://api.sandbox.push.apple.com/3/device/${device.token}`,
      redirect: "manual",
      expiresIn: 60,
      signature: 86,
    });
    expect(seen.queued).toHaveLength(outcome === "queued" ? 1 : 0);
    expect(JSON.stringify(seen.queued)).not.toContain(device.token);
    const expected = state ?? (outcome === "invalid_token" ? "invalidated" : "active");
    expect(seen.device).toEqual({ state: expected });
  });

  // The TypeScript version takes this for a transport error and sends the notification again.
  it.each([
    [200, "sent", 0],
    [429, "queued", 1],
  ])("believes the status %i even if the body breaks off", async (status, outcome, count) => {
    respond = () => new Response(broken(), { status });
    const { json } = await signingConfiguration();
    const seen = await relay("swift", await withDevice(), { APNS_PROVIDER_KEYS: json });
    expect(seen.logs.join()).toContain(`"outcomes":{"${outcome}":1}`);
    expect(seen.logs.join()).not.toContain("apns_transport_or_signing_failed");
    expect(seen.queued).toHaveLength(count);
  });

  it("sends to the production host", async () => {
    const { configuration } = await signingConfiguration();
    const json = JSON.stringify([
      configuration,
      { ...configuration, environment: "production", key_id: "PRODKEY001" },
    ]);
    const device = await withDevice("production");
    const seen = await compare({ APNS_PROVIDER_KEYS: json }, device);
    expect(seen.requests).toMatchObject([
      {
        url: `https://api.push.apple.com/3/device/${device.token}`,
        header: '{"alg":"ES256","kid":"PRODKEY001"}',
      },
    ]);
  });

  it("queues a retry without an error log after a timeout", async () => {
    const original = AbortSignal.timeout.bind(AbortSignal);
    let expire = () => {};
    const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation((milliseconds) => {
      if (milliseconds !== 10_000) return original(milliseconds);
      const controller = new AbortController();
      expire = () => controller.abort(new DOMException("secret", "TimeoutError"));
      return controller.signal;
    });
    // Only the signal of the request ends it.
    respond = ({ signal }) =>
      new Promise((_, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason));
        expire();
      });
    const { json } = await signingConfiguration();
    const seen = await compare({ APNS_PROVIDER_KEYS: json });
    timeout.mockRestore();
    expect(seen.queued).toMatchObject([{ options: 63 }]);
    expect(seen.logs.join()).not.toContain("apns_transport_or_signing_failed");
  });

  it("gives up after ten seconds", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    const { json } = await signingConfiguration();
    await relay("swift", await withDevice(), { APNS_PROVIDER_KEYS: json });
    expect(timeout.mock.calls).toEqual([[10_000]]);
    timeout.mockRestore();
  });

  it("keeps the event open if the queue refuses the retry", async () => {
    respond = () => new Response(null, { status: 503 });
    sendToQueue = () => Promise.reject(new Error("secret"));
    const { json } = await signingConfiguration();
    const seen = await compare({ APNS_PROVIDER_KEYS: json });
    expect(seen.result).toEqual({ status: 503, retryAfter: "60" });
    expect(seen.logs.join()).not.toContain("secret");
  });

  it("signs JWTs that the public key accepts and keeps one for 50 minutes", async () => {
    const device = await withDevice();
    for (const version of versions) {
      const { json, publicKey } = await signingConfiguration();
      const start = Date.now();
      const clock = vi.spyOn(Date, "now");
      const tokenAt = async (minutes: number) => {
        clock.mockReturnValue(start + minutes * 60_000);
        requests = [];
        // The event itself must look current.
        const seen = await relayRaw(version, device, { APNS_PROVIDER_KEYS: json });
        const token = requests[0]?.headers.get("authorization")?.slice(7);
        return token ?? seen;
      };
      const first = await tokenAt(0);
      const [header, claims, signature] = first.split(".");
      expect(JSON.parse(atob(claims ?? "")).iat).toBe(Math.floor(start / 1000));
      expect(
        await crypto.subtle.verify(
          { name: "ECDSA", hash: "SHA-256" },
          publicKey,
          fromBase64Url(signature ?? "") ?? new Uint8Array(),
          bytes(`${header}.${claims}`),
        ),
      ).toBe(true);
      expect(await tokenAt(49.9)).toBe(first);
      const second = await tokenAt(50);
      expect(second).not.toBe(first);
      expect(await tokenAt(51)).toBe(second);
      // A clock that went back must not make a new JWT.
      expect(await tokenAt(49)).toContain("apns_signing_failed");
      clock.mockRestore();
    }
  });
  async function relayRaw(version: Version, { owner }: Device, change: object) {
    logs = [];
    await run("DELETE FROM delivery_dedup WHERE account_id = ?1", owner.enrolled.account_id);
    await post(workers[version], owner, change);
    return logs.join();
  }

  it("uses one JWT for concurrent pushes", async () => {
    const devices = await Promise.all([1, 2, 3].map(() => withDevice()));
    for (const version of versions) {
      const { json } = await signingConfiguration();
      requests = [];
      await Promise.all(
        devices.map(({ owner }) =>
          relayRaw(version, { owner } as Device, { APNS_PROVIDER_KEYS: json }),
        ),
      );
      const tokens = requests.map((request) => request.headers.get("authorization"));
      expect(tokens).toHaveLength(3);
      expect(new Set(tokens).size).toBe(1);
      for (const { owner } of devices)
        await run("DELETE FROM delivery_dedup WHERE account_id = ?1", owner.enrolled.account_id);
    }
  });

  it("uses one JWT even if the request that started later signs first", async () => {
    const [early, late] = [await withDevice(), await withDevice()];
    const { json } = await signingConfiguration();
    const start = Date.now();
    const clock = vi.spyOn(Date, "now");
    const original = crypto.subtle.sign.bind(crypto.subtle);
    const change = { APNS_PROVIDER_KEYS: json };
    const seen = new Set<string | null>();
    // Without a JWT, and when it is due for renewal.
    for (const minutes of [0, 51]) {
      const [reached, release] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
      let signatures = 0;
      const sign = vi
        .spyOn(crypto.subtle, "sign")
        .mockImplementation(async (algorithm, key, data) => {
          const isJWT = typeof algorithm === "object" && algorithm.name === "ECDSA";
          if (isJWT && ++signatures === 1) {
            reached.resolve();
            await release.promise;
          }
          return original(algorithm, key, data);
        });
      requests = [];
      clock.mockReturnValue(start + minutes * 60_000);
      const first = relayRaw("swift", early, change);
      await reached.promise;
      clock.mockReturnValue(start + minutes * 60_000 + 5);
      await relayRaw("swift", late, change);
      release.resolve();
      await first;
      sign.mockRestore();

      expect(signatures).toBe(2);
      const tokens = requests.map((request) => request.headers.get("authorization"));
      expect(tokens).toHaveLength(2);
      expect(new Set(tokens).size).toBe(1);
      seen.add(tokens[0] ?? null);
    }
    clock.mockRestore();
    expect(seen.size).toBe(2);
  });

  it("uses the new key after the setting changes", async () => {
    const device = await withDevice();
    for (const version of versions) {
      const claims = [];
      for (const team_id of ["TEAMAAAAAA", "TEAMBBBBBB"]) {
        const { configuration } = await signingConfiguration();
        const APNS_PROVIDER_KEYS = JSON.stringify([{ ...configuration, team_id }]);
        claims.push((await relay(version, device, { APNS_PROVIDER_KEYS })).requests[0]?.claim.iss);
      }
      expect(claims).toEqual(["TEAMAAAAAA", "TEAMBBBBBB"]);
    }
  });

  type Configuration = Awaited<ReturnType<typeof signingConfiguration>>["configuration"];
  const one =
    (change: object) =>
    (key: Configuration): string =>
      JSON.stringify([{ ...key, ...change }]);
  const pem = (change: (body: string) => string) => (key: Configuration) =>
    one({
      private_key: change(key.private_key.replaceAll(/-----[A-Z ]+-----|\s/g, "")),
    })(key);
  const wrap = (body: string) => `-----BEGIN PRIVATE KEY-----\n${body}\n-----END PRIVATE KEY-----`;
  it.each<[string, (key: Configuration) => string | undefined, string]>([
    ["a missing setting", () => undefined, "not_configured"],
    ["an empty setting", () => "", "not_configured"],
    ["spaces", () => " \n\t", "not_configured"],
    ["no keys", () => "[]", "not_configured"],
    ["malformed JSON", () => "{", "failed"],
    ["an object", () => "{}", "failed"],
    ["a key for production", one({ environment: "production" }), "not_configured"],
    ["a key for another topic", one({ topic: "other" }), "not_configured"],
    ["an unknown environment", one({ environment: "test" }), "failed"],
    ["an invalid topic", one({ topic: "a b" }), "failed"],
    ["a long topic", one({ topic: "a".repeat(256) }), "failed"],
    ["a short key ID", one({ key_id: "ABC" }), "failed"],
    ["a lowercase team ID", one({ team_id: "abcdefghij" }), "failed"],
    ["an unknown field", one({ more: 1 }), "failed"],
    ["a missing field", one({ team_id: undefined }), "failed"],
    ["an empty key", one({ private_key: "" }), "failed"],
    ["a long key", one({ private_key: "a".repeat(4097) }), "failed"],
    ["a key that is not PEM", one({ private_key: "a" }), "failed"],
    ["an unreadable key", one({ private_key: wrap("AAAA") }), "failed"],
    ["a key in one line", pem(wrap), "sent"],
    ["a key in short lines", pem((body) => wrap(body.replaceAll(/(.{7})/g, "$1\r\n "))), "sent"],
    ["a key without padding", pem((body) => wrap(body.replaceAll("=", ""))), "sent"],
    ["a key with spaces after it", pem((body) => `${wrap(body)} \n\n`), "sent"],
    ["a key with text after it", pem((body) => `${wrap(body)}x`), "failed"],
    ["a key with a space before it", pem((body) => ` ${wrap(body)}`), "failed"],
    [
      "a key without line breaks",
      pem((body) => `-----BEGIN PRIVATE KEY-----${body}-----END PRIVATE KEY-----`),
      "failed",
    ],
    ["the same key twice", (key) => JSON.stringify([key, key]), "failed"],
    [
      "two topics with one key ID",
      (key) => JSON.stringify([key, { ...key, topic: "other" }]),
      "failed",
    ],
    [
      "two keys for one topic",
      (key) => JSON.stringify([key, { ...key, key_id: "OTHERKEY01" }]),
      "failed",
    ],
    [
      "eight keys",
      (key) =>
        JSON.stringify([
          ...Array.from({ length: 7 }, (_, index) => ({
            ...key,
            topic: `other${index}`,
            key_id: `OTHERKEY0${index}`,
          })),
          key,
        ]),
      "sent",
    ],
    [
      "nine keys",
      (key) =>
        JSON.stringify([
          ...Array.from({ length: 8 }, (_, index) => ({
            ...key,
            topic: `other${index}`,
            key_id: `OTHERKEY0${index}`,
          })),
          key,
        ]),
      "failed",
    ],
  ])("treats %s in the settings like the TypeScript version", async (_, configure, outcome) => {
    const { configuration } = await signingConfiguration();
    const seen = await compare({ APNS_PROVIDER_KEYS: configure(configuration) });
    expect(seen.logs.join()).toContain(`"outcomes":{"${outcome}":1}`);
    expect(seen.logs.join()).not.toContain(configuration.private_key.slice(30, 60));
  });

  it("sends test notifications and verification codes like the TypeScript version", async () => {
    const { json } = await signingConfiguration();
    const device = await withDevice();
    const { owner } = device;
    const test = (version: Version) =>
      observe(version, async (worker) => {
        const request = new Request("https://notification.test/v1/notifications/test", {
          method: "POST",
          headers: bearer(owner),
        });
        const change = bindings({ APNS_PROVIDER_KEYS: json });
        return (await worker.fetch(request as never, change, createExecutionContext())).status;
      });
    const [ts, sw] = [await test("typescript"), await test("swift")];
    for (const { requests } of [ts, sw])
      expect(requests[0]?.headers["apns-collapse-id"]).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const hide = (seen: typeof ts) =>
      JSON.stringify(seen).replace(/"apns-collapse-id":"[^"]+"/, '""');
    expect(ts.result).toBe(200);
    expectSame(hide(sw), hide(ts), randomOf(device));
  });
});

describe("The retry queue in Swift", () => {
  const event = {
    aps: { alert: { "loc-key": "You have a new notification." }, sound: "default" },
    event_type: "mention",
    post_id: "1",
    route_id: "3b241101-e2bb-4255-8caf-4136c566a962",
  };
  const message = "You have a new direct message.";
  const test = {
    aps: { alert: { "loc-key": "You have a new notification." }, sound: "default" },
    event_type: "test",
  };
  const image = "https://pbs.twimg.com/profile_images/1/a.jpg";
  const actor = { username: "a", name: "n", image };
  const excerpt = { title: "@a", body: "text" };
  const extended = (alert: object) => ({ alert, sound: "default", "mutable-content": 1 });
  const titled = { title: "Tweetbox", "loc-key": "You have a new notification." };
  const follow = { ...event, event_type: "follow", post_id: undefined };
  const dm = { ...follow, event_type: "dm" };
  const sealed = { event_id: `x2_${"A".repeat(43)}`, sealed: "A".repeat(40) };

  let device: Device;
  let config = "";
  beforeAll(async () => {
    device = await withDevice();
    config = (await signingConfiguration()).json;
  });
  const job = (change: object = {}) => ({
    accountId: device.owner.enrolled.account_id,
    authority: { kind: "relay", credentialId: device.owner.enrolled.relay_credential_id },
    deviceId: device.deviceId,
    fingerprint: device.fingerprint,
    environment: "sandbox",
    topic,
    eventKey: "k".repeat(43),
    apnsId: "3b241101-e2bb-4255-8caf-4136c566a962",
    expiresAt: Date.now() + 30 * 60_000,
    payload: event,
    ...change,
  });
  const consume = (version: Version, bodies: unknown[], attempts = 1, change: object = {}) =>
    observe(version, async (worker) => {
      const results: unknown[] = [];
      const messages = bodies.map((body, index) => ({
        id: String(index),
        timestamp: new Date(),
        attempts,
        body: structuredClone(body),
        ack: () => results.push([index, "ack"]),
        retry: (options: object) => results.push([index, "retry", options]),
      }));
      const batch = { queue: "retries", messages } as unknown as MessageBatch;
      await worker.queue(
        batch,
        bindings({ APNS_PROVIDER_KEYS: config, ...change }) as never,
        createExecutionContext(),
      );
      return results;
    });
  async function compareQueue(bodies: unknown[], attempts?: number, change?: object) {
    const reset = () =>
      run("UPDATE devices SET state = 'active', updated_at = 1 WHERE id = ?1", device.deviceId);
    await reset();
    const ts = await consume("typescript", bodies, attempts, change);
    await reset();
    const sw = await consume("swift", bodies, attempts, change);
    await reset();
    // zod reorders the fields of the payload.
    const parse = (seen: typeof ts) => ({
      ...seen,
      requests: seen.requests.map(({ body, ...rest }) => ({ ...rest, body: JSON.parse(body) })),
    });
    expectSame(parse(sw), parse(ts), randomOf(device));
    return ts;
  }

  it.each<[string, () => unknown, boolean]>([
    ["an event", () => job(), true],
    ["text", () => JSON.stringify(job()), false],
    ["null", () => null, false],
    ["an array", () => [job()], false],
    ["an unknown field", () => job({ token: "t" }), false],
    ["a missing field", () => job({ topic: undefined }), false],
    ["an invalid account", () => job({ accountId: "x" }), false],
    ["an invalid fingerprint", () => job({ fingerprint: `f1.${"A".repeat(42)}` }), false],
    ["another environment", () => job({ environment: "test" }), false],
    ["a short event key", () => job({ eventKey: "k" }), false],
    ["an invalid APNs ID", () => job({ apnsId: "x" }), false],
    ["a fractional time", () => job({ expiresAt: Date.now() + 1000.5 }), false],
    ["a negative time", () => job({ expiresAt: -1 }), false],
    ["an expired job", () => job({ expiresAt: Date.now() - 1 }), false],
    ["a job from the future", () => job({ expiresAt: Date.now() + 61 * 60_000 }), false],
    ["an unknown authority", () => job({ authority: { kind: "x" } }), false],
    [
      "an authority with another field",
      () => job({ authority: { ...job().authority, x: 1 } }),
      false,
    ],
    [
      "another credential",
      () => job({ authority: { kind: "relay", credentialId: crypto.randomUUID() } }),
      false,
    ],
    ["another device", () => job({ deviceId: crypto.randomUUID() }), false],
    ["another token", () => job({ fingerprint: `f1.${"A".repeat(43)}` }), false],
    ["another account", () => job({ accountId: crypto.randomUUID() }), false],
    ["production", () => job({ environment: "production" }), false],
    ["another topic", () => job({ topic: "other" }), false],
    ["a test under relay authority", () => job({ payload: test }), false],
    [
      "a test",
      () => job({ payload: test, authority: { kind: "installation", installationId: id() } }),
      true,
    ],
    [
      "a test with its fields in another order",
      () =>
        job({
          payload: {
            event_type: "test",
            aps: { sound: "default", alert: test.aps.alert },
          },
          authority: { kind: "installation", installationId: id() },
        }),
      true,
    ],
    [
      "an event under installation authority",
      () => job({ authority: { kind: "installation", installationId: id() } }),
      false,
    ],
    [
      "a test of another installation",
      () =>
        job({
          payload: test,
          authority: { kind: "installation", installationId: crypto.randomUUID() },
        }),
      false,
    ],
  ])("handles %s like the TypeScript version", async (_, body, isSent) => {
    const seen = await compareQueue([body()]);
    expect(seen.requests).toHaveLength(isSent ? 1 : 0);
    expect(seen.result).toEqual([[0, "ack"]]);
  });
  const id = () => device.owner.enrolled.installation_id;

  it.each<[string, object, boolean]>([
    ["a mention", event, true],
    ["a mention without a post", { ...event, post_id: undefined }, true],
    ["a post with a leading zero", { ...event, post_id: "01" }, false],
    ["no route", { ...event, route_id: undefined }, false],
    ["an unknown type", { ...event, event_type: "x" }, false],
    ["an unknown field", { ...event, url: "u" }, false],
    ["another sound", { ...event, aps: { ...event.aps, sound: "x" } }, false],
    ["no sound", { ...event, aps: { alert: event.aps.alert } }, false],
    ["a badge", { ...event, aps: { ...event.aps, badge: 1 } }, false],
    ["another text", { ...event, aps: { ...event.aps, alert: { "loc-key": "x" } } }, false],
    ["a plain alert", { ...event, aps: { ...event.aps, alert: "x" } }, false],
    [
      "a mention with a message text",
      { ...event, aps: { ...event.aps, alert: { "loc-key": message } } },
      true,
    ],
    ["a titled mention", { ...event, aps: { ...event.aps, alert: titled } }, true],
    ["a preview", { ...event, aps: extended(excerpt), actor }, true],
    ["a preview without an actor", { ...event, aps: { ...event.aps, alert: excerpt } }, true],
    [
      "a preview without the extension",
      { ...event, aps: { ...event.aps, alert: excerpt }, actor },
      false,
    ],
    ["the extension without an actor", { ...event, aps: extended(excerpt) }, false],
    ["another actor", { ...event, aps: extended(excerpt), actor: { username: "b" } }, false],
    ["an actor with a fixed text", { ...event, aps: extended(titled), actor }, false],
    [
      "an unsafe excerpt",
      { ...event, aps: extended({ ...excerpt, body: "a\u202Eb" }), actor },
      false,
    ],
    [
      "an excerpt with another field",
      { ...event, aps: extended({ ...excerpt, x: 1 }), actor },
      false,
    ],
    [
      "another image",
      { ...event, aps: extended(excerpt), actor: { ...actor, image: "https://a/" } },
      false,
    ],
    ["a null name", { ...event, aps: extended(excerpt), actor: { ...actor, name: null } }, false],
    [
      "another value of mutable-content",
      { ...event, aps: { ...extended(excerpt), "mutable-content": 0 }, actor },
      false,
    ],
    ["a mention with a follower", { ...event, follower_username: "a" }, false],
    ["a connection test", follow, true],
    ["a follow", { ...follow, aps: extended(titled) }, true],
    ["a follow with a post", { ...follow, post_id: "1", aps: extended(titled) }, false],
    ["a follow without a title", { ...follow, aps: extended(event.aps.alert) }, false],
    [
      "a follow with a message text",
      { ...follow, aps: extended({ ...titled, "loc-key": message }) },
      false,
    ],
    ["a follower", { ...follow, aps: extended(titled), follower_username: "a" }, true],
    [
      "a follower with a profile",
      { ...follow, aps: extended(titled), follower_username: "a", actor },
      true,
    ],
    ["a profile without a follower", { ...follow, aps: extended(titled), actor }, false],
    [
      "another follower",
      { ...follow, aps: extended(titled), follower_username: "A", actor },
      false,
    ],
    [
      "an empty profile",
      { ...follow, aps: extended(titled), follower_username: "a", actor: { username: "a" } },
      false,
    ],
    ["a follower in a connection test", { ...follow, follower_username: "a" }, false],
    ["a direct message", { ...dm, aps: { ...event.aps, alert: { "loc-key": message } } }, true],
    ["a direct message with the other text", dm, true],
    ["a direct message with an excerpt", { ...dm, aps: { ...event.aps, alert: excerpt } }, false],
    [
      "an encrypted message",
      { ...dm, aps: extended({ ...titled, "loc-key": message }), dm_preview: sealed },
      true,
    ],
    [
      "an encrypted message with the other text",
      { ...dm, aps: extended(titled), dm_preview: sealed },
      false,
    ],
    [
      "an encrypted message without a title",
      { ...dm, aps: extended({ "loc-key": message }), dm_preview: sealed },
      false,
    ],
    ["an encrypted message without the extension", { ...dm, dm_preview: sealed }, false],
    [
      "an encrypted message with an actor",
      { ...dm, aps: extended({ ...titled, "loc-key": message }), dm_preview: sealed, actor },
      false,
    ],
    [
      "an encrypted mention",
      { ...event, aps: extended({ ...titled, "loc-key": message }), dm_preview: sealed },
      false,
    ],
    [
      "a message of another event",
      {
        ...dm,
        aps: extended({ ...titled, "loc-key": message }),
        dm_preview: { ...sealed, event_id: "x" },
      },
      false,
    ],
    [
      "an unreadable message",
      {
        ...dm,
        aps: extended({ ...titled, "loc-key": message }),
        dm_preview: { ...sealed, sealed: "A" },
      },
      false,
    ],
  ])("checks the payload of %s like the TypeScript version", async (_, payload, isSent) => {
    const seen = await compareQueue([job({ payload })]);
    expect(seen.requests).toHaveLength(isSent ? 1 : 0);
  });

  it.each([
    [
      "a revoked credential",
      "UPDATE relay_credentials SET revoked_at = 1 WHERE account_id = ?1",
      "UPDATE relay_credentials SET revoked_at = NULL WHERE account_id = ?1",
    ],
    [
      "an expired credential",
      "UPDATE relay_credentials SET expires_at = 1 WHERE account_id = ?1",
      "UPDATE relay_credentials SET expires_at = NULL WHERE account_id = ?1",
    ],
    [
      "a revoked installation",
      "UPDATE installations SET revoked_at = 1 WHERE account_id = ?1",
      "UPDATE installations SET revoked_at = NULL WHERE account_id = ?1",
    ],
    [
      "a disabled account",
      "UPDATE notification_accounts SET state = 'disabled' WHERE id = ?1",
      "UPDATE notification_accounts SET state = 'active' WHERE id = ?1",
    ],
  ])("discards a job after %s", async (_, change, undo) => {
    await run(change, device.owner.enrolled.account_id);
    const seen = await compareQueue([job()]);
    await run(undo, device.owner.enrolled.account_id);
    expect(seen.requests).toEqual([]);
    expect(seen.logs.join()).toContain('"reason":"unauthorized"');
  });

  it("discards a job of a credential that belongs to another account", async () => {
    const other = await withDevice();
    const credentialId = other.owner.enrolled.relay_credential_id;
    const seen = await compareQueue([job({ authority: { kind: "relay", credentialId } })]);
    expect(seen.logs.join()).toContain('"reason":"unauthorized"');
  });

  it.each([200, 400, 403, 410, 429, 500])(
    "handles the status %i on each attempt",
    async (status) => {
      respond = () => new Response(reason("BadDeviceToken"), { status });
      for (const attempts of [1, 2, 3]) await compareQueue([job()], attempts);
    },
  );

  it("handles each message of a batch", async () => {
    respond = () => new Response(null, { status: 503 });
    const seen = await compareQueue([job(), null, job({ expiresAt: 1 }), job()]);
    expect(seen.result).toEqual([
      [0, "retry", { delaySeconds: 1899 }],
      [1, "ack"],
      [2, "ack"],
      [3, "retry", { delaySeconds: 1899 }],
    ]);
  });

  it.each<[string, () => object, number]>([
    ["paused delivery", () => ({ PUBLIC_TRIAL: "x" }), 0],
    ["an invalid policy", () => ({ APP_ATTEST_POLICY: "{" }), 0],
    ["invalid keys", () => ({ DEVICE_TOKEN_KEYS: "{" }), 0],
    ["no database", () => ({ DB: { prepare: () => failing } }), 0],
    ["no APNs keys", () => ({ APNS_PROVIDER_KEYS: undefined }), 0],
    ["another topic", () => ({ APNS_TOPICS: "other" }), 0],
  ])("handles %s on each attempt like the TypeScript version", async (_, change, count) => {
    for (const attempts of [1, 2]) {
      const seen = await compareQueue([job(), job()], attempts, change());
      expect(seen.requests).toHaveLength(count);
      expect(seen.result).toHaveLength(2);
    }
  });
  const fail = async () => {
    throw new Error("D1_ERROR: secret");
  };
  const failing = { bind: () => failing, all: fail, first: fail, raw: fail, run: fail };

  it("delivers messages that the other version queued", async () => {
    const other = await withDevice();
    for (const [first, second] of [
      ["typescript", "swift"],
      ["swift", "typescript"],
    ] as const) {
      respond = () => new Response(null, { status: 503 });
      await relay(first, other, { APNS_PROVIDER_KEYS: config });
      const [body] = queued.map(({ body }) => body);
      const sent = requests[0]?.headers.get("apns-id");
      respond = () => new Response();
      const seen = await consume(second, [body]);
      expect(seen.result).toEqual([[0, "ack"]]);
      expect(seen.logs.join()).not.toContain("discarded");
      expect(requests[0]?.headers.get("apns-id")).toBe(sent);
    }
  });
});
