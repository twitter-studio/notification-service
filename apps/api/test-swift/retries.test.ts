import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
// The TypeScript arm: remove this import, its entry in `workers`, and "typescript" from `versions`.
import typescript from "../src/index";
import { loadDeviceTokenKeys, sealDeviceToken } from "../src/security/device-token";
import { deleteAccountMessage, deviceMessage } from "../src/security/installation-key";
import { enrollNewDevice } from "../test/helpers/api";
import { signingConfiguration } from "../test/helpers/apns";
import { topic, withDevice } from "./support/device";
import swift from "./support/entry";
import { bearer, challengeFor, type Owner, run, versions } from "./support/versions";

// Runs both complete Workers. Only APNs, the queue, and the rate limits are replaced.
const workers = { typescript, swift };
type Version = keyof typeof workers;
type Respond = (request: Request) => Promise<Response> | Response;
type Device = Awaited<ReturnType<typeof withDevice>>;

let respond: Respond = () => new Response();
let requests: Request[] = [];
let logs: string[] = [];
let queued: { body: Record<string, unknown>; delay: number | undefined }[] = [];
let config = "";

beforeAll(async () => {
  config = (await signingConfiguration()).json;
});
beforeEach(() => {
  respond = () => new Response();
  [requests, logs, queued] = [[], [], []];
  vi.spyOn(Math, "random").mockReturnValue(0.55);
  for (const level of ["log", "info", "error"] as const)
    vi.spyOn(console, level).mockImplementation((value) => {
      logs.push(typeof value === "string" ? value : JSON.stringify(value));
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
    APNS_PROVIDER_KEYS: config,
    APNS_RETRIES: {
      sendBatch() {},
      async send(body: Record<string, unknown>, options: { delaySeconds?: number }) {
        queued.push({ body: structuredClone(body), delay: options.delaySeconds });
      },
    },
    ...change,
  }) as unknown as Env;

async function call(
  version: Version,
  method: string,
  path: string,
  options: { headers?: Record<string, string>; body?: unknown; bindings?: object } = {},
) {
  const request = new Request(`https://notification.test${path}`, {
    method,
    headers: { "Content-Type": "application/json", ...options.headers },
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  });
  const context = createExecutionContext();
  const response = await workers[version].fetch(
    request as never,
    bindings(options.bindings),
    context,
  );
  await waitOnExecutionContext(context);
  const text = await response.text();
  return { status: response.status, body: text === "" ? undefined : JSON.parse(text) };
}

const routeId = "3b241101-e2bb-4255-8caf-4136c566a962";
/** Sends an event with the relay credential of the owner. */
const relay = (version: Version, owner: Owner, event: object = {}, change: object = {}) =>
  call(version, "POST", "/v1/notifications", {
    headers: { Authorization: `Bearer ${owner.enrolled.relay_secret}` },
    body: {
      event_id: "event-1",
      type: "mention",
      route_id: routeId,
      post_id: "1234567890123456789",
      occurred_at: new Date().toISOString(),
      ...event,
    },
    bindings: change,
  });

/** Gives the messages to the queue consumer and returns what it did with each. */
async function consume(version: Version, bodies: unknown[], attempts = 1, change: object = {}) {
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
  await workers[version].queue(batch, bindings(change) as never, createExecutionContext());
  return results;
}

const fixed = { aps: { alert: { "loc-key": "You have a new notification." }, sound: "default" } };
const event = { ...fixed, event_type: "mention", post_id: "1", route_id: routeId };
const test = { ...fixed, event_type: "test" };
/** A queued message as both versions write it. */
const job = (device: Device, change: object = {}) => ({
  accountId: device.owner.enrolled.account_id,
  authority: { kind: "relay", credentialId: device.owner.enrolled.relay_credential_id },
  deviceId: device.deviceId,
  fingerprint: device.fingerprint,
  environment: "sandbox",
  topic,
  eventKey: "k".repeat(43),
  apnsId: routeId,
  expiresAt: Date.now() + 30 * 60_000,
  payload: event,
  ...change,
});
const testJob = (device: Device, installationId = device.owner.enrolled.installation_id) =>
  job(device, { payload: test, authority: { kind: "installation", installationId } });

const read = async (request: Request | undefined) => ({
  url: request?.url,
  headers: Object.fromEntries(request?.headers ?? []),
  body: (await request?.clone().text()) ?? "",
});
const rowOf = (deviceId: string) =>
  env.DB.prepare("SELECT * FROM devices WHERE id = ?1")
    .bind(deviceId)
    .first<Record<string, string | number | null>>();
/** The reasons of the `delivery_discarded` log lines. */
const discards = () =>
  logs.flatMap((line) => {
    const match = /"event":"delivery_discarded"/.test(line) && /"reason":"([a-z_]+)"/.exec(line);
    return match ? [match[1]] : [];
  });
const newToken = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
const seal = async ({ owner }: Device, token: string) =>
  sealDeviceToken(await loadDeviceTokenKeys(env), token, {
    installationId: owner.enrolled.installation_id,
    apnsEnvironment: "sandbox",
    topic,
  });
const gone = (timestamp: number) =>
  new Response(JSON.stringify({ reason: "Unregistered", timestamp }), { status: 410 });
const uuid = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

describe("With APNs replaced", () => {
  // The TypeScript client keeps the `fetch` that it sees when it reads a new key setting.
  beforeAll(() => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const request = new Request(input, init);
      requests.push(request.clone() as Request);
      return respond(request);
    });
  });
  afterAll(() => {
    vi.mocked(globalThis.fetch).mockRestore();
  });

  describe.each(versions)("The verification push in %s", (version) => {
    async function register(owner: Owner, token = newToken()) {
      const id = owner.enrolled.installation_id;
      const challenge = await challengeFor("device");
      const signed = { apnsEnvironment: "sandbox", topic, apnsToken: token };
      const signature = await owner.device.sign(deviceMessage(challenge, id, signed));
      const body = { apns_token: token, apns_environment: "sandbox", topic, challenge, signature };
      const response = await call(version, "PUT", `/v1/devices/${id}`, {
        headers: bearer(owner),
        body,
      });
      const row = await env.DB.prepare("SELECT * FROM devices WHERE installation_id = ?1")
        .bind(id)
        .first<Record<string, string | number | null>>();
      return { response, token, row };
    }

    it("carries the code in one background push, and the code verifies the device", async () => {
      const owner = await enrollNewDevice();

      const { response, token, row } = await register(owner);

      expect(response).toEqual({
        status: 200,
        body: { device_id: row?.id, state: "active", verified: false, verification_sent: true },
      });
      expect(requests).toHaveLength(1);
      const { url, headers, body } = await read(requests[0]);
      expect(url).toBe(`https://api.sandbox.push.apple.com/3/device/${token}`);
      expect(headers).toMatchObject({
        "apns-push-type": "background",
        "apns-priority": "5",
        "apns-topic": topic,
        "content-type": "application/json",
      });
      expect(headers["apns-id"]).toMatch(uuid);
      expect(headers).not.toHaveProperty("apns-collapse-id");
      const code: string = JSON.parse(body).verification.code;
      expect(code).toMatch(/^tsv_[A-Za-z0-9_-]{43}$/);
      expect(body).toBe(
        JSON.stringify({
          aps: { "content-available": 1 },
          verification: { device_id: row?.id, code },
        }),
      );
      expect(queued).toEqual([]);

      const path = `/v1/devices/${owner.enrolled.installation_id}/verification`;
      const verified = await call(version, "POST", path, {
        headers: bearer(owner),
        body: { code },
      });
      expect(verified).toEqual({
        status: 200,
        body: { device_id: row?.id, state: "active", verified: true },
      });
      expect(logs.join()).not.toContain(code);
      expect(logs.join()).not.toContain(token);
    });

    it("does not queue a code that APNs could not take", async () => {
      respond = () => new Response(null, { status: 503 });

      const { response, row } = await register(await enrollNewDevice());

      expect(response.body).toMatchObject({ verified: false, verification_sent: false });
      expect(requests).toHaveLength(1);
      expect(queued).toEqual([]);
      expect(row).toMatchObject({ state: "active", verified_at: null });
      const { code } = JSON.parse((await read(requests[0])).body).verification;
      expect(logs.join()).not.toContain(code);
    });

    it.each<[string, string, () => Response]>([
      ["410 Unregistered", "invalidated", () => gone(Date.now())],
      [
        "410 Unregistered from before the registration",
        "active",
        () => gone(Date.now() - 3600_000),
      ],
      [
        "400 BadDeviceToken",
        "invalidated",
        () => new Response(JSON.stringify({ reason: "BadDeviceToken" }), { status: 400 }),
      ],
    ])("%s for the code leaves the device %s", async (_, state, answer) => {
      respond = answer;
      const other = await withDevice();
      const before = await rowOf(other.deviceId);

      const { response, row } = await register(await enrollNewDevice());

      expect(response).toEqual({
        status: 200,
        body: { device_id: row?.id, state, verified: false, verification_sent: false },
      });
      expect(row).toMatchObject({ state, verified_at: null });
      expect(requests).toHaveLength(1);
      expect(queued).toEqual([]);
      expect(await rowOf(other.deviceId)).toEqual(before);
    });
  });

  describe.each(versions)("A 410 for a queued push in %s", (version) => {
    it("invalidates the device", async () => {
      const [device, other] = [await withDevice(), await withDevice()];
      const before = await rowOf(other.deviceId);
      respond = () => gone(Date.now());

      expect(await consume(version, [job(device)])).toEqual([[0, "ack"]]);

      expect(requests).toHaveLength(1);
      expect((await rowOf(device.deviceId))?.state).toBe("invalidated");
      expect(await rowOf(other.deviceId)).toEqual(before);
    });

    it("keeps a device that registered after the time that APNs names", async () => {
      const [device, other] = [await withDevice(), await withDevice()];
      const before = [await rowOf(device.deviceId), await rowOf(other.deviceId)];
      respond = () => gone(Date.now() - 3600_000);

      expect(await consume(version, [job(device)])).toEqual([[0, "ack"]]);

      expect(requests).toHaveLength(1);
      expect([await rowOf(device.deviceId), await rowOf(other.deviceId)]).toEqual(before);
    });

    it("keeps a device that registers again while APNs answers", async () => {
      const [device, other] = [await withDevice(), await withDevice()];
      const before = await rowOf(other.deviceId);
      const again = await seal(device, device.token);
      respond = async () => {
        await run(
          "UPDATE devices SET apns_token_ciphertext = ?2, updated_at = ?3 WHERE id = ?1",
          device.deviceId,
          again.ciphertext,
          Date.now(),
        );
        return gone(Date.now() + 1000);
      };

      expect(await consume(version, [job(device)])).toEqual([[0, "ack"]]);

      expect(requests).toHaveLength(1);
      expect(await rowOf(device.deviceId)).toMatchObject({
        state: "active",
        apns_token_ciphertext: again.ciphertext,
      });
      expect(await rowOf(other.deviceId)).toEqual(before);
    });

    it("discards a job for the token that the device had before", async () => {
      const [device, other] = [await withDevice(), await withDevice()];
      const next = await seal(device, newToken());
      await run(
        "UPDATE devices SET apns_token_ciphertext = ?2, token_fingerprint = ?3 WHERE id = ?1",
        device.deviceId,
        next.ciphertext,
        next.fingerprint,
      );
      const before = [await rowOf(device.deviceId), await rowOf(other.deviceId)];
      respond = () => gone(Date.now());

      expect(await consume(version, [job(device)])).toEqual([[0, "ack"]]);

      expect(requests).toEqual([]);
      expect(discards()).toEqual(["inactive_device"]);
      expect([await rowOf(device.deviceId), await rowOf(other.deviceId)]).toEqual(before);
    });
  });

  describe.each(versions)("What changed since a push was queued in %s", (version) => {
    it.each([
      ["paused", "UPDATE devices SET state = 'disabled_by_user' WHERE id = ?1"],
      ["invalidated", "UPDATE devices SET state = 'invalidated' WHERE id = ?1"],
      ["not verified", "UPDATE devices SET verified_at = NULL WHERE id = ?1"],
    ])("discards a job for a device that is %s", async (_, change) => {
      const device = await withDevice();
      await run(change, device.deviceId);

      expect(await consume(version, [job(device)])).toEqual([[0, "ack"]]);

      expect(requests).toEqual([]);
      expect(discards()).toEqual(["inactive_device"]);
    });

    it.each([
      ["an event", job],
      ["a test", testJob],
    ])("discards %s of a deleted account", async (_, make) => {
      const device = await withDevice();
      const { owner } = device;
      const challenge = await challengeFor("delete_account");
      const message = deleteAccountMessage(challenge, owner.enrolled.installation_id);
      const deleted = await call(version, "DELETE", "/v1/account", {
        headers: bearer(owner),
        body: { challenge, signature: await owner.device.sign(message) },
      });
      expect(deleted.status).toBe(204);
      expect(await rowOf(device.deviceId)).toBeNull();

      expect(await consume(version, [make(device)])).toEqual([[0, "ack"]]);

      expect(requests).toEqual([]);
      expect(discards()).toEqual(["unauthorized"]);
    });

    it("delivers a test after the relay credential is revoked, but not after the installation is", async () => {
      const device = await withDevice();
      const { account_id: account, installation_id: installation } = device.owner.enrolled;
      await run("UPDATE relay_credentials SET revoked_at = ?2 WHERE account_id = ?1", account, 1);

      expect(await consume(version, [testJob(device)])).toEqual([[0, "ack"]]);
      expect(requests).toHaveLength(1);
      expect(discards()).toEqual([]);
      // The same message under the authority of the credential stops here.
      expect(await consume(version, [job(device)])).toEqual([[0, "ack"]]);
      expect(requests).toHaveLength(1);
      expect(discards()).toEqual(["unauthorized"]);

      await run("UPDATE installations SET revoked_at = ?2 WHERE id = ?1", installation, 1);
      expect(await consume(version, [testJob(device)])).toEqual([[0, "ack"]]);
      expect(requests).toHaveLength(1);
      expect(discards()).toEqual(["unauthorized", "unauthorized"]);
    });

    it("discards a test under an installation of another account", async () => {
      const [device, other] = [await withDevice(), await withDevice()];

      const result = await consume(version, [
        testJob(device, other.owner.enrolled.installation_id),
      ]);

      expect(result).toEqual([[0, "ack"]]);
      expect(requests).toEqual([]);
      expect(discards()).toEqual(["unauthorized"]);
    });

    it.each([
      ["a list", `${topic},com.example.Other`],
      ["a leading space", ` ${topic}`],
    ])("discards a job if APNS_TOPICS has %s", async (_, APNS_TOPICS) => {
      const device = await withDevice();

      const result = await consume(version, [job(device)], 1, { APNS_TOPICS });

      expect(result).toEqual([[0, "ack"]]);
      expect(requests).toEqual([]);
      expect(discards()).toEqual(["inactive_device"]);
    });
  });

  const image = "https://pbs.twimg.com/profile_images/1/example_normal.jpg";
  const preview = {
    event: {
      type: "like",
      post_id: "123",
      preview: {
        author: "example",
        excerpt: "Sample tweet",
        author_name: "Example Name",
        author_image: image,
      },
    },
    payload: {
      aps: {
        alert: { title: "@example", body: "Sample tweet" },
        sound: "default",
        "mutable-content": 1,
      },
      event_type: "like",
      post_id: "123",
      route_id: routeId,
      actor: { username: "example", name: "Example Name", image },
    },
  };
  const messageId = `x2_${"A".repeat(43)}`;
  const message = {
    event: { event_id: messageId, type: "dm", post_id: undefined, dm_preview: "A".repeat(40) },
    payload: {
      aps: {
        alert: { title: "Tweetbox", "loc-key": "You have a new direct message." },
        sound: "default",
        "mutable-content": 1,
      },
      event_type: "dm",
      route_id: routeId,
      dm_preview: { event_id: messageId, sealed: "A".repeat(40) },
    },
  };

  describe.each(versions)("A push that %s queued itself", (version) => {
    it.each([
      ["a preview with its author", preview],
      ["an encrypted message", message],
    ])("is sent again unchanged for %s", async (_, { event, payload }) => {
      const device = await withDevice();
      respond = () => new Response(null, { status: 503 });

      expect((await relay(version, device.owner, event)).status).toBe(202);

      expect(requests).toHaveLength(1);
      const first = await read(requests[0]);
      // Both versions write the fields in this order.
      expect(first.body).toBe(JSON.stringify(payload));
      expect(first.headers["apns-collapse-id"]).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(queued).toHaveLength(1);
      const { expiresAt, ...rest } = queued[0]?.body ?? {};
      const { expiresAt: _expiresAt, ...expected } = job(device, {
        eventKey: first.headers["apns-collapse-id"],
        apnsId: first.headers["apns-id"],
        payload,
      });
      expect(rest).toEqual(expected);
      expect(String(Math.floor(Number(expiresAt) / 1000))).toBe(first.headers["apns-expiration"]);
      expect(JSON.stringify(queued)).not.toContain(device.token);
      expect(JSON.stringify(queued)).not.toContain("PRIVATE KEY");

      respond = () => new Response();
      requests = [];
      expect(await consume(version, [queued[0]?.body])).toEqual([[0, "ack"]]);

      expect(requests).toHaveLength(1);
      const second = await read(requests[0]);
      const { authorization: _jwt, ...headers } = first.headers;
      expect(second).toMatchObject({ url: first.url, headers, body: first.body });
      expect(discards()).toEqual([]);
    });
  });

  describe.each(versions)("The payload of a queued push in %s", (version) => {
    const extended = (alert: object) => ({ alert, sound: "default", "mutable-content": 1 });
    const titled = { title: "Tweetbox", "loc-key": "You have a new notification." };
    const excerpt = { title: "@a", body: "text" };
    const actor = { username: "a", name: "n", image };
    const follow = { event_type: "follow", route_id: routeId, aps: extended(titled) };
    const follower = { ...follow, follower_username: "a" };
    const sealed = { event_id: messageId, sealed: "A".repeat(40) };
    let device: Device;
    beforeAll(async () => {
      device = await withDevice();
    });

    it.each<[string, object]>([
      ["a follower with only a name", { ...follower, actor: { username: "a", name: "n" } }],
      ["a follower with only an image", { ...follower, actor: { username: "a", image } }],
      [
        "a follower in mixed case",
        {
          ...follow,
          follower_username: "ExampleUser",
          actor: { username: "ExampleUser", name: "Display name" },
        },
      ],
    ])("delivers %s", async (_, payload) => {
      expect(await consume(version, [job(device, { payload })])).toEqual([[0, "ack"]]);

      expect(requests).toHaveLength(1);
      expect(JSON.parse((await read(requests[0])).body)).toEqual(payload);
      expect(discards()).toEqual([]);
    });

    it.each<[string, object]>([
      ["a route that is not a UUID", { ...event, route_id: "12345" }],
      [
        "a name with a direction override",
        { ...follower, actor: { username: "a", name: "A\u202eB" } },
      ],
      [
        "a follower whose case differs from the profile",
        {
          ...follow,
          follower_username: "exampleuser",
          actor: { username: "ExampleUser", name: "Display name" },
        },
      ],
      ["a follow with an encrypted message", { ...follower, actor, dm_preview: sealed }],
      ["a follow with an excerpt and its author", { ...follow, aps: extended(excerpt), actor }],
      [
        "a test with the fields of an event",
        { ...event, event_type: "test", post_id: undefined, aps: extended(excerpt), actor },
      ],
    ])("discards %s", async (_, payload) => {
      expect(await consume(version, [job(device, { payload })])).toEqual([[0, "ack"]]);

      expect(requests).toEqual([]);
      expect(discards()).toEqual(["invalid_job"]);
    });
  });

  describe.each(versions)("The delay of a retry in %s", (version) => {
    it.each([
      [0, 503, 900],
      [0, 429, 60],
      [0.999, 503, 989],
      [0.999, 429, 65],
    ])("with the random number %d after a %i on the first push", async (random, status, delay) => {
      const device = await withDevice();
      vi.spyOn(Math, "random").mockReturnValue(random);
      respond = () => new Response(null, { status });

      expect((await relay(version, device.owner)).status).toBe(202);

      expect(queued.map(({ delay }) => delay)).toEqual([delay]);
    });

    it.each([
      [0, 503, 1800],
      [0.5, 503, 1890],
      [0.999, 503, 1979],
      [0, 429, 120],
      [0.5, 429, 126],
      [0.999, 429, 131],
    ])("with the random number %d after a %i from the queue", async (random, status, delay) => {
      const device = await withDevice();
      vi.spyOn(Math, "random").mockReturnValue(random);
      respond = () => new Response(null, { status });

      const result = await consume(version, [job(device)]);

      expect(result).toEqual([[0, "retry", { delaySeconds: delay }]]);
      expect(queued).toEqual([]);
    });
  });

  describe.each(versions)("The body of an answer from APNs in %s", (version) => {
    /** A body of 2,048-byte chunks that records what its reader does. */
    function body(chunks: number, closes: boolean) {
      const seen = { cancelled: false, drained: false };
      let sent = 0;
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sent++ < chunks) return controller.enqueue(new Uint8Array(2048));
          seen.drained = true;
          if (closes) controller.close();
        },
        cancel() {
          seen.cancelled = true;
        },
      });
      return { seen, stream };
    }

    it("is released after a 400 that is too long to read", async () => {
      const device = await withDevice();
      // It never ends, so only a reader that gives up gets past it.
      const { seen, stream } = body(1, false);
      respond = () => new Response(stream, { status: 400 });

      expect((await relay(version, device.owner)).status).toBe(202);

      expect(seen).toEqual({ cancelled: true, drained: false });
      expect(logs.join()).toContain('"outcomes":{"failed":1}');
      expect((await rowOf(device.deviceId))?.state).toBe("active");
      expect(queued).toEqual([]);
    });

    it("is released after a 200", async () => {
      const device = await withDevice();
      const { seen, stream } = body(4, true);
      respond = () => new Response(stream);

      expect((await relay(version, device.owner)).status).toBe(202);

      // Neither version reads it to the end.
      expect(seen).toEqual({ cancelled: true, drained: false });
      expect(logs.join()).toContain('"outcomes":{"sent":1}');
      expect(queued).toEqual([]);
    });
  });

  describe.each(versions)("A device for production in %s", (version) => {
    it("gets nothing if only the sandbox has a key", async () => {
      const device = await withDevice("production");

      expect((await relay(version, device.owner)).status).toBe(202);

      expect(logs.join()).toContain('"outcomes":{"not_configured":1}');
      expect(requests).toEqual([]);
      expect(queued).toEqual([]);
      expect((await rowOf(device.deviceId))?.state).toBe("active");
    });
  });
});

// Runs after the tests above have put `fetch` back. vitest.config.ts answers 200 for this token only.
describe.each(versions)("The real fetch in %s", (version) => {
  it("reaches APNs", async () => {
    const device = await withDevice();
    const token = "ab".repeat(32);
    const { ciphertext, fingerprint } = await seal(device, token);
    await run(
      "UPDATE devices SET apns_token_ciphertext = ?2, token_fingerprint = ?3 WHERE id = ?1",
      device.deviceId,
      ciphertext,
      fingerprint,
    );
    try {
      // A new key setting, so that the TypeScript client does not keep the replaced `fetch`.
      const { json } = await signingConfiguration();
      const sent = await call(version, "POST", "/v1/notifications/test", {
        headers: bearer(device.owner),
        bindings: { APNS_PROVIDER_KEYS: json },
      });

      expect(sent).toEqual({ status: 200, body: { status: "sent" } });
      expect(logs.join()).toContain('"event":"apns_response","status":200,"push_type":"alert"');
      expect(requests).toEqual([]);
    } finally {
      // The fingerprint of this token is unique among verified devices.
      await run("DELETE FROM devices WHERE id = ?1", device.deviceId);
    }
  });
});
