import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
// The TypeScript version, which goes away: only `workers.typescript` and `attested.typescript` use it.
import { createApp } from "../src/app";
import typescript from "../src/index";
import {
  deleteAccountMessage,
  enrollmentMessage,
  sessionMessage,
} from "../src/security/installation-key";
import { enrollNewDevice } from "../test/helpers/api";
import { signingConfiguration } from "../test/helpers/apns";
import { newDeviceKey } from "../test/helpers/device-key";
import { clientAddress } from "../test/helpers/http";
import { expectLimitReached, outcomeOf } from "../test/helpers/rate-limit";
import { policy } from "../test/security/app-attest/fixtures";
import { authorities, newAppAttestKey } from "./support/app-attest";
import { withDevice } from "./support/device";
import swift from "./support/entry";
import { createSwiftRelay } from "./support/relay";
import { challengeFor, type Owner, run, versions } from "./support/versions";

type Fetch = (request: Request, bindings: Env, context: ExecutionContext) => Promise<Response>;
// The complete Workers. A test replaces only the bindings that it names.
const workers = { typescript, swift };
type Version = keyof typeof workers;
const deployed = (version: Version): Fetch => {
  const worker = workers[version];
  return async (request, bindings, context) =>
    worker.fetch(request as never, bindings as never, context);
};

// The same programs with App Attest roots of the tests, and pushes that the tests count.
const push = vi.fn(async () => ({ kind: "sent" as const }));
const sendDeviceVerification = vi.fn(async () => true);
const attestedApp = createApp({
  appAttestVerifier: authorities.verifier,
  push,
  sendDeviceVerification,
});
const attestedRelay = createSwiftRelay({
  appAttestRoots: authorities.verifier.roots,
  gateway: () => ({ push, sendDeviceVerification }),
});
const attested: Record<Version, Fetch> = {
  typescript: async (request, bindings, context) => attestedApp.fetch(request, bindings, context),
  swift: async (request, bindings, context) =>
    attestedRelay.fetch(request as never, bindings, context),
};

let logs: string[] = [];
let outgoing: Request[] = [];
// The TypeScript client keeps the first fetch that it sees, so replace it once.
beforeAll(() => {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    outgoing.push(new Request(input, init));
    return new Response();
  });
});
afterAll(() => {
  vi.restoreAllMocks();
});
beforeEach(() => {
  [logs, outgoing] = [[], []];
  push.mockClear();
  sendDeviceVerification.mockClear();
  for (const level of ["log", "info", "warn", "error"] as const)
    vi.spyOn(console, level).mockImplementation((...values) => {
      for (const value of values)
        logs.push(typeof value === "string" ? value : JSON.stringify(value));
    });
});
/** The log lines that are objects of this event. */
const logged = (event: string) =>
  logs.flatMap((line) => {
    try {
      const entry = JSON.parse(line) as { event?: string };
      return entry.event === event ? [entry] : [];
    } catch {
      return [];
    }
  });

const allow = { limit: async () => ({ success: true }) };
type Options = {
  authorization?: string | undefined;
  headers?: Record<string, string>;
  body?: unknown;
  /** A value of `undefined` removes the binding. */
  bindings?: Record<string, unknown>;
};
async function request(
  fetch: Fetch,
  method: string,
  path: string,
  { authorization, headers, body, bindings = {} }: Options = {},
) {
  const all: Record<string, unknown> = {
    ...env,
    AUTH_RATE_LIMITER: allow,
    CLIENT_RATE_LIMITER: allow,
    INSTALLATION_RATE_LIMITER: allow,
    RELAY_RATE_LIMITER: allow,
    TOKEN_RATE_LIMITER: allow,
    ...bindings,
  };
  for (const [name, value] of Object.entries(all)) if (value === undefined) delete all[name];
  const context = createExecutionContext();
  const response = await fetch(
    new Request(`https://notification.test${path}`, {
      method,
      headers: {
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        ...(authorization === undefined ? {} : { Authorization: authorization }),
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
    all as unknown as Env,
    context,
  );
  await waitOnExecutionContext(context);
  return { status: response.status, headers: response.headers, text: await response.text() };
}
const call = (version: Version, method: string, path: string, options?: Options) =>
  request(deployed(version), method, path, options);

const event = () => ({
  event_id: crypto.randomUUID(),
  route_id: crypto.randomUUID(),
  type: "follow",
  occurred_at: new Date().toISOString(),
});
const session = (owner: Owner) => `Bearer ${owner.enrolled.session.token}`;
const relaySecret = (owner: Owner) => `Bearer ${owner.enrolled.relay_secret}`;
const count = async (table: string, account: string) =>
  (
    await env.DB.prepare(`SELECT count(*) AS n FROM ${table} WHERE account_id = ?1`)
      .bind(account)
      .first<{ n: number }>()
  )?.n;
const lastUsed = async (owner: Owner) =>
  (
    await env.DB.prepare("SELECT last_used_at FROM relay_credentials WHERE id = ?1")
      .bind(owner.enrolled.relay_credential_id)
      .first<{ last_used_at: number | null }>()
  )?.last_used_at;

/** The protected request of each kind of credential, with a well-formed token that nobody has. */
const probes = {
  session: (version: Version, options: Options) =>
    call(version, "GET", "/v1/settings", {
      authorization: `Bearer tss_${"A".repeat(43)}`,
      ...options,
    }),
  relay: (version: Version, options: Options) =>
    call(version, "POST", "/v1/notifications", {
      authorization: `Bearer tsr_${"A".repeat(43)}`,
      body: event(),
      ...options,
    }),
};
const kinds = ["session", "relay"] as const;

describe.each(versions)("The limit before authentication in %s", (version) => {
  /** D1 with a count of the statements that it received. */
  function counted() {
    let statements = 0;
    const DB = {
      prepare(sql: string) {
        statements++;
        return env.DB.prepare(sql);
      },
      batch(batch: D1PreparedStatement[]) {
        statements++;
        return env.DB.batch(batch);
      },
    };
    return { DB, statements: () => statements };
  }
  /** Repeats a request under the real limit until it answers 429, which must not reach D1. */
  async function expectLimit(
    attempt: (bindings: Record<string, unknown>) => ReturnType<typeof call>,
  ) {
    const { DB, statements } = counted();
    let last: Awaited<ReturnType<typeof call>> | undefined;
    await expectLimitReached(120, async () => {
      const before = statements();
      last = await attempt({ AUTH_RATE_LIMITER: env.AUTH_RATE_LIMITER, DB });
      const outcome = outcomeOf(last.status, 401);
      expect(statements() > before).toBe(outcome === "passed");
      return outcome;
    });
    expect(last?.headers.get("Retry-After")).toBe("60");
  }

  // Miniflare shares the limits between the versions and the tests, so each case has its own address.
  it.each(kinds)(
    "answers 429 without reading D1 after 120 unknown %s tokens from one address",
    async (kind) => {
      const headers = { "CF-Connecting-IP": clientAddress() };
      await expectLimit((bindings) => probes[kind](version, { headers, bindings }));
    },
    60_000,
  );

  it("counts the Workers of each zone that share Cloudflare's egress address separately", async () => {
    const suffix = `${version}-${crypto.randomUUID().slice(0, 8)}.workers.dev`;
    const headers = (zone: string) => ({
      "CF-Connecting-IP": "2a06:98c0:3600::103",
      "CF-Worker": `${zone}-${suffix}`,
    });
    await expectLimit((bindings) => probes.relay(version, { headers: headers("first"), bindings }));
    const other = await probes.relay(version, {
      headers: headers("second"),
      bindings: { AUTH_RATE_LIMITER: env.AUTH_RATE_LIMITER },
    });
    expect(other.status).toBe(401);
  }, 60_000);

  it.each(kinds)(
    "answers 429 to a %s request that the limiter refuses, before it reads D1",
    async (kind) => {
      const limit = vi.fn(async (_: { key: string }) => ({ success: false }));
      const read = vi.fn(() => {
        throw new Error("D1 must not be accessed");
      });
      const response = await probes[kind](version, {
        headers: { "CF-Connecting-IP": "2001:db8:1:2::123" },
        bindings: { AUTH_RATE_LIMITER: { limit }, DB: { prepare: read, batch: read } },
      });
      expect(response.status).toBe(429);
      expect(response.headers.get("Retry-After")).toBe("60");
      expect(read).not.toHaveBeenCalled();
      expect(limit.mock.calls).toEqual([[{ key: "ip6:2001:db8:1:2::/64" }]]);
    },
  );
});

describe.each(versions)("Credentials in %s", (version) => {
  const settings = (authorization: string, bindings?: Record<string, unknown>) =>
    call(version, "GET", "/v1/settings", { authorization, ...(bindings && { bindings }) });
  const notify = (authorization: string, bindings?: Record<string, unknown>) =>
    call(version, "POST", "/v1/notifications", {
      authorization,
      body: event(),
      ...(bindings && { bindings }),
    });
  const usage = (owner: Owner) => count("relay_usage", owner.enrolled.account_id);

  it("refuses a valid session token and a valid relay secret under another scheme or route", async () => {
    const { owner } = await withDevice();
    const { session: tokens, relay_secret: secret } = owner.enrolled;
    for (const response of [
      await settings(`Basic ${tokens.token}`),
      await settings(`bearer ${tokens.token}`),
      await settings(`Bearer ${secret}`),
      await notify(`Basic ${secret}`),
      await notify(`bearer ${secret}`),
      await notify(`Bearer ${tokens.token}`),
      await notify(`bearer ${tokens.token}`),
    ]) {
      expect(response.status).toBe(401);
      expect(response.headers.get("WWW-Authenticate")).toContain("Bearer");
    }
    expect(await usage(owner)).toBe(0);
    expect(await lastUsed(owner)).toBeNull();
    expect(outgoing).toEqual([]);
  });

  it("gives each of two accounts its own settings and counts its own events", async () => {
    const [first, second] = [await withDevice(), await withDevice()];
    const keys: string[] = [];
    const limiter = {
      limit: async ({ key }: { key: string }) => {
        keys.push(key);
        return { success: true };
      },
    };
    const bindings = { AUTH_RATE_LIMITER: limiter };
    const address = { "CF-Connecting-IP": "192.0.2.84" };
    for (const { owner, deviceId } of [first, second]) {
      const response = await call(version, "GET", "/v1/settings", {
        authorization: session(owner),
        headers: address,
        bindings,
      });
      expect(response.status).toBe(200);
      expect(JSON.parse(response.text)).toEqual({
        device: { device_id: deviceId, state: "active", verified: true },
        relay_credential: { id: owner.enrolled.relay_credential_id, expires_at: null },
      });
    }
    expect(await lastUsed(first.owner)).toBeNull();

    const body = event();
    const accepted = await call(version, "POST", "/v1/notifications", {
      authorization: relaySecret(first.owner),
      headers: address,
      body,
      bindings,
    });
    expect(accepted.status).toBe(202);
    expect(JSON.parse(accepted.text)).toEqual({ event_id: body.event_id, status: "accepted" });
    expect([await usage(first.owner), await usage(second.owner)]).toEqual([1, 0]);
    expect(await lastUsed(first.owner)).toEqual(expect.any(Number));
    expect(await lastUsed(second.owner)).toBeNull();

    expect((await notify(relaySecret(second.owner), bindings)).status).toBe(202);
    expect([await usage(first.owner), await usage(second.owner)]).toEqual([1, 1]);
    expect(keys.slice(0, 3)).toEqual(Array(3).fill("ip:192.0.2.84"));
    expect(keys).toHaveLength(4);
  });
});

describe.each(versions)("The switches of production in %s", (version) => {
  const appId = "TESTTEAM01.com.example";
  const production = (switches: Record<string, unknown> = {}) => ({
    APP_ATTEST_POLICY: JSON.stringify({ mode: "required", environment: "production", appId }),
    ...switches,
  });
  /** Marks an installation as attested in production, which a test cannot do with Apple's roots. */
  async function verify(owner: Owner) {
    const id = owner.enrolled.installation_id;
    await run("UPDATE installations SET attestation_state = 'verified' WHERE id = ?1", id);
    await run(
      "INSERT INTO installation_attestations VALUES (?1, ?2, 'p', 0, ?3, 'production', 'ar1.x')",
      id,
      crypto.randomUUID().replaceAll("-", "").padEnd(43, "0"),
      appId,
    );
    return owner;
  }
  const apnsKeys = async () => {
    const { configuration } = await signingConfiguration();
    return {
      APNS_PROVIDER_KEYS: JSON.stringify([{ ...configuration, environment: "production" }]),
    };
  };
  const paused = [
    ["absent", undefined],
    ["invalid", "invalid"],
  ] as const;

  /** What an installation can and cannot do while delivery is paused. */
  async function expectPaused(fetch: Fetch, owner: Owner, token: string, bindings: object) {
    const account = owner.enrolled.account_id;
    const send = (method: string, path: string, options: Options = {}) =>
      request(fetch, method, path, { bindings: { ...bindings }, ...options });
    const authorization = `Bearer ${token}`;

    expect((await send("GET", "/v1/settings", { authorization })).status).toBe(200);
    for (const stopped of [
      await send("POST", "/v1/notifications/test", { authorization }),
      await send("POST", "/v1/notifications", {
        authorization: relaySecret(owner),
        body: event(),
      }),
    ]) {
      expect(stopped.status).toBe(503);
      expect(stopped.headers.get("Retry-After")).toBe("900");
    }
    expect(outgoing).toEqual([]);
    expect(push).not.toHaveBeenCalled();
    expect(sendDeviceVerification).not.toHaveBeenCalled();
    expect(await count("relay_usage", account)).toBe(0);
    expect(await count("delivery_dedup", account)).toBe(0);

    const challenge = await challengeFor("delete_account");
    const signature = await owner.device.sign(
      deleteAccountMessage(challenge, owner.enrolled.installation_id),
    );
    const deleted = await send("DELETE", "/v1/account", {
      authorization,
      body: { challenge, signature },
    });
    expect(deleted.status).toBe(204);
    const row = await env.DB.prepare("SELECT state FROM notification_accounts WHERE id = ?1")
      .bind(account)
      .first();
    expect(row).toEqual({ state: "deleted" });
  }

  it.each(paused)(
    "keeps settings and deletion and stops every push while the delivery switch is %s",
    async (_, value) => {
      const { owner } = await withDevice("production");
      await verify(owner);
      const bindings = production({ PUBLIC_DELIVERY_ENABLED: value, ...(await apnsKeys()) });
      await expectPaused(deployed(version), owner, owner.enrolled.session.token, bindings);
    },
  );

  // Shows that the paused requests above would have reached APNs.
  it("sends both kinds of push to APNs while the delivery switch is on", async () => {
    const { owner, token } = await withDevice("production");
    await verify(owner);
    const bindings = production({ PUBLIC_DELIVERY_ENABLED: "true", ...(await apnsKeys()) });
    const test = await call(version, "POST", "/v1/notifications/test", {
      authorization: session(owner),
      bindings,
    });
    expect(test.status).toBe(200);
    const accepted = await call(version, "POST", "/v1/notifications", {
      authorization: relaySecret(owner),
      body: event(),
      bindings,
    });
    expect(accepted.status).toBe(202);
    const url = `https://api.push.apple.com/3/device/${token}`;
    expect(outgoing.map((request) => request.url)).toEqual([url, url]);
  });

  it.each(paused)(
    "renews the session of an attested installation while the delivery switch is %s",
    async (_, value) => {
      const attest = { ...policy, mode: "required", environment: "production" };
      const bindings = (switches: object = {}) => ({
        APP_ATTEST_POLICY: JSON.stringify(attest),
        ...switches,
      });
      const post = (body: unknown, switches: object, path = "/v1/enrollments") =>
        request(attested[version], "POST", path, { body, bindings: bindings(switches) });
      const key = await newAppAttestKey({ environment: "production" });
      const device = await newDeviceKey();
      const challenge = await challengeFor("enroll");
      const message = enrollmentMessage(challenge, device.publicKey);
      const body = {
        challenge,
        public_key: device.publicKey,
        signature: await device.sign(message),
        app_attest: await key.attest(message),
      };
      const [enrollOnly, sendOnly] = [
        { PUBLIC_ENROLLMENT_ENABLED: "true" },
        { PUBLIC_DELIVERY_ENABLED: "true" },
      ];
      const trial = { ...enrollOnly, ...sendOnly, PUBLIC_TRIAL: '{"resume":true}' };
      expect((await post(body, trial)).status).toBe(403);
      expect((await post(body, sendOnly)).status).toBe(403);
      expect((await post({ ...body, app_attest: undefined }, enrollOnly)).status).toBe(401);
      const enrolled = await post(body, enrollOnly);
      expect(enrolled.status).toBe(201);
      const owner = { device, enrolled: JSON.parse(enrolled.text) } as Owner;

      const check = await challengeFor("session");
      const proof = sessionMessage(check, owner.enrolled.installation_id);
      const renewal = {
        installation_id: owner.enrolled.installation_id,
        challenge: check,
        signature: await device.sign(proof),
        app_attest: await key.assert(1)(proof),
      };
      const switches = { PUBLIC_DELIVERY_ENABLED: value };
      const renewed = await post(renewal, switches, "/v1/sessions");
      expect(renewed.status).toBe(201);
      const { token } = (JSON.parse(renewed.text) as { session: { token: string } }).session;
      expect(token).not.toBe(owner.enrolled.session.token);
      await expectPaused(attested[version], owner, token, bindings(switches));
    },
  );

  it("answers 409 to a test push without a device while the delivery switch is on", async () => {
    const owner = await verify(await enrollNewDevice());
    const test = (bindings: Record<string, unknown>) =>
      call(version, "POST", "/v1/notifications/test", { authorization: session(owner), bindings });
    const on = { PUBLIC_DELIVERY_ENABLED: "true" };
    expect((await test(production(on))).status).toBe(409);
    for (const trial of ['{"resume":true}', "invalid"]) {
      const stopped = await test(production({ ...on, PUBLIC_TRIAL: trial }));
      expect(stopped.status).toBe(503);
      expect(stopped.headers.get("Retry-After")).toBe("900");
    }
  });

  it.each<[string, Record<string, unknown>]>([
    ["delivery is not switched on", {}],
    [
      "a trial binding is present beside both switches",
      {
        PUBLIC_ENROLLMENT_ENABLED: "true",
        PUBLIC_DELIVERY_ENABLED: "true",
        PUBLIC_TRIAL: JSON.stringify({ until: Date.now() + 60_000, resume: true }),
      },
    ],
  ])("acknowledges a queued push without sending it while %s", async (_, switches) => {
    const results: unknown[] = [];
    const messages = [
      {
        id: crypto.randomUUID(),
        timestamp: new Date(),
        attempts: 1,
        body: {},
        ack: () => results.push("ack"),
        retry: () => results.push("retry"),
      },
    ];
    const batch = { queue: "notification-apns-retries", messages } as unknown as MessageBatch;
    await workers[version].queue(
      batch,
      { ...env, ...production(switches) } as never,
      createExecutionContext(),
    );
    expect(results).toEqual(["ack"]);
    expect(outgoing).toEqual([]);
    expect(logged("delivery_discarded")).toEqual([
      { event: "delivery_discarded", reason: "operations_paused" },
    ]);
  });
});

describe.each(versions)("The logs of %s", (version) => {
  const CANARY = "private-canary-do-not-log";

  it("count a 403 once under the request ID of the server, without anything that the caller sent", async () => {
    const device = await newDeviceKey();
    const challenge = await challengeFor("enroll");
    const response = await call(version, "POST", `/v1/enrollments?secret=${CANARY}`, {
      authorization: `Bearer ${CANARY}`,
      headers: { "X-Request-Id": CANARY, "X-Private": CANARY },
      body: {
        challenge,
        public_key: device.publicKey,
        signature: await device.sign(enrollmentMessage(challenge, device.publicKey)),
        invite_code: CANARY,
      },
    });
    expect(response.status).toBe(403);
    const id = response.headers.get("X-Request-Id");
    expect(id).toMatch(/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
    expect(logged("http_request")).toEqual([
      {
        event: "http_request",
        request_id: id,
        status: 403,
        server_error_count: 0,
        auth_error_count: 1,
        throttled_count: 0,
      },
    ]);
    expect(logs.join("\n")).not.toContain(CANARY);
    expect(response.text).not.toContain(CANARY);
  });
});

describe.each(versions)("The APNs keys of %s", (version) => {
  const health = (bindings: Record<string, unknown>) =>
    call(version, "GET", "/health", { bindings });

  it("are not needed for the health check", async () => {
    const response = await health({ APNS_PROVIDER_KEYS: undefined });
    expect(response.status).toBe(200);
    expect(JSON.parse(response.text)).toEqual({ status: "ok" });
  });

  it("leave the health check and the refusal of a request without credentials alone if they are invalid", async () => {
    const bindings = { APNS_PROVIDER_KEYS: "invalid-private-input" };
    const response = await health(bindings);
    expect(response.status).toBe(200);
    expect(JSON.parse(response.text)).toEqual({ status: "ok" });
    const path = "/v1/relay-credentials/00000000-0000-4000-8000-000000000000";
    const refused = await call(version, "DELETE", path, { bindings });
    expect(refused.status).toBe(401);
    expect(refused.headers.get("WWW-Authenticate")).toContain("Bearer");
    expect(logs.join("\n")).not.toContain("invalid-private-input");
  });
});
