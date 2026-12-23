import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app";
import { appleAppAttest } from "../src/security/app-attest/verifier";
import {
  type ChallengePurpose,
  challengeKeyFromEnv,
  issueChallenge,
} from "../src/security/challenge";
import { deleteAccountMessage } from "../src/security/installation-key";
import { createSwiftRelay } from "../src/swift/relay";
import { enrollNewDevice } from "../test/helpers/api";

const typescript = createApp();
const swift = createSwiftRelay(appleAppAttest);
const versions = ["typescript", "swift"] as const;
type Version = (typeof versions)[number];
type Owner = Awaited<ReturnType<typeof enrollNewDevice>>;

/** The order of what a request did: rate-limit keys and queries. */
let steps: string[] = [];
/** Runs after a request has read the installation and before it writes. */
let beforeWrite: () => Promise<unknown> = async () => {};

async function send(
  version: Version,
  method: string,
  path: string,
  options: { headers?: Record<string, string>; body?: unknown; bindings?: object } = {},
) {
  const limiter = (name: string) => ({
    limit: async ({ key }: { key: string }) => {
      steps.push(`${name} ${key}`);
      if (name === "installation") await beforeWrite();
      return { success: true };
    },
  });
  const request = new Request(`https://notification.test${path}`, {
    method,
    headers: { "Content-Type": "application/json", ...options.headers },
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  });
  const bindings = {
    ...env,
    AUTH_RATE_LIMITER: limiter("auth"),
    INSTALLATION_RATE_LIMITER: limiter("installation"),
    ...options.bindings,
  } as Env;
  const context = createExecutionContext();
  const response =
    version === "swift"
      ? await swift.fetch(request as never, bindings, context)
      : await typescript.fetch(request, bindings, context);
  const text = await response.text();
  const id = response.headers.get("X-Request-Id") ?? "missing";
  return {
    status: response.status,
    headers: { ...Object.fromEntries(response.headers), "x-request-id": "" },
    text: text.replaceAll(id, "<request id>"),
  };
}

const bearer = (owner: Owner) => ({ Authorization: `Bearer ${owner.enrolled.session.token}` });
const run = (sql: string, ...values: unknown[]) =>
  env.DB.prepare(sql)
    .bind(...values)
    .run();
const challengeFor = async (purpose: ChallengePurpose) =>
  (await issueChallenge(await challengeKeyFromEnv(env), purpose)).challenge;

/** Fills every table that belongs to an account. */
async function fill(owner: Owner) {
  const { account_id: account, installation_id: installation } = owner.enrolled;
  const device = crypto.randomUUID();
  await run(
    `INSERT INTO devices (id, installation_id, apns_token_ciphertext, token_fingerprint, apns_environment, topic, verified_at)
     VALUES (?1, ?2, 'v1.x', ?3, 'sandbox', 't', 5)`,
    device,
    installation,
    `f1.${device}`,
  );
  await run(
    `INSERT INTO device_verifications (device_id, code_hash, token_fingerprint, apns_environment, topic, expires_at)
     VALUES (?1, ?2, 'f1.x', 'sandbox', 't', 9)`,
    device,
    "h".repeat(43),
  );
  await run(
    "INSERT INTO installation_attestations VALUES (?1, ?2, 'p', 0, 'a', 'development', 'ar1.x')",
    installation,
    crypto.randomUUID().replaceAll("-", "").padEnd(43, "0"),
  );
  await run("INSERT INTO relay_usage (account_id, window_start, count) VALUES (?1, 1, 1)", account);
  await run(
    `INSERT INTO delivery_dedup (account_id, event_key, state, lease_id, accepted_at, updated_at)
     VALUES (?1, ?2, 'done', 'l', 1, 1)`,
    account,
    "e".repeat(43),
  );
  return device;
}

async function counts(owner: Owner, device: string) {
  const { account_id: account, installation_id: installation } = owner.enrolled;
  const count = async (table: string, column: string, value: string) =>
    (
      await env.DB.prepare(`SELECT count(*) AS n FROM ${table} WHERE ${column} = ?1`)
        .bind(value)
        .first<{ n: number }>()
    )?.n;
  return {
    state: (
      await env.DB.prepare("SELECT state FROM notification_accounts WHERE id = ?1")
        .bind(account)
        .first<{ state: string }>()
    )?.state,
    dedup: await count("delivery_dedup", "account_id", account),
    usage: await count("relay_usage", "account_id", account),
    credentials: await count("relay_credentials", "account_id", account),
    sessions: await count("sessions", "account_id", account),
    installations: await count("installations", "account_id", account),
    devices: await count("devices", "installation_id", installation),
    attestations: await count("installation_attestations", "installation_id", installation),
    verifications: await count("device_verifications", "device_id", device),
  };
}
const full = {
  state: "active",
  ...Object.fromEntries(
    [
      ...["dedup", "usage", "credentials", "sessions"],
      ...["installations", "devices", "attestations", "verifications"],
    ].map((name) => [name, 1]),
  ),
};
const empty = {
  ...Object.fromEntries(Object.keys(full).map((name) => [name, 0])),
  state: "deleted",
};

beforeEach(() => {
  steps = [];
  beforeWrite = async () => {};
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("Sessions in Swift", () => {
  const required = (over = {}) => ({
    APP_ATTEST_POLICY: JSON.stringify({
      mode: "required",
      appId: "TESTTEAM01.com.example",
      environment: "development",
      ...over,
    }),
  });
  const attest = (owner: Owner, state = "verified") =>
    Promise.all([
      run(
        "INSERT INTO installation_attestations VALUES (?1, ?2, 'p', 0, 'TESTTEAM01.com.example', 'development', 'ar1.x')",
        owner.enrolled.installation_id,
        crypto.randomUUID().replaceAll("-", "").padEnd(43, "0"),
      ),
      run(
        "UPDATE installations SET attestation_state = ?2 WHERE id = ?1",
        owner.enrolled.installation_id,
        state,
      ),
    ]);
  const change = (sql: string) => (owner: Owner) => run(sql, owner.enrolled.installation_id);

  it.each<[string, (owner: Owner) => Promise<unknown>, number, object?]>([
    ["a valid session", async () => {}, 200],
    [
      "an expired session",
      change("UPDATE sessions SET expires_at = 1 WHERE installation_id = ?1"),
      401,
    ],
    [
      "a revoked session",
      change("UPDATE sessions SET revoked_at = 1 WHERE installation_id = ?1"),
      401,
    ],
    [
      "a revoked installation",
      change("UPDATE installations SET revoked_at = 1 WHERE id = ?1"),
      401,
    ],
    [
      "a disabled account",
      change(
        "UPDATE notification_accounts SET state = 'disabled' WHERE id = (SELECT account_id FROM installations WHERE id = ?1)",
      ),
      401,
    ],
    ["a pending installation where App Attest is required", async () => {}, 401, required()],
    ["a verified installation where App Attest is required", attest, 200, required()],
    [
      "a verified state without a key",
      change("UPDATE installations SET attestation_state = 'verified' WHERE id = ?1"),
      401,
      required(),
    ],
    ["a key without the verified state", (owner) => attest(owner, "pending"), 401, required()],
    ["a key of another app", attest, 401, required({ appId: "TESTTEAM01.com.other" })],
    ["a key of another environment", attest, 401, required({ environment: "production" })],
    ["an invalid policy", async () => {}, 500, { APP_ATTEST_POLICY: "" }],
  ])("treats %s like the TypeScript version", async (_, prepare, status, bindings = {}) => {
    const owner = await enrollNewDevice();
    await prepare(owner);
    const [ts, sw] = [
      await send("typescript", "GET", "/v1/settings", { headers: bearer(owner), bindings }),
      await send("swift", "GET", "/v1/settings", { headers: bearer(owner), bindings }),
    ];

    expect(ts.status).toBe(status);
    expect(sw).toEqual(ts);
  });

  it("refuses a session whose account does not own the installation", async () => {
    const [owner, other] = [await enrollNewDevice(), await enrollNewDevice()];
    await run(
      "UPDATE sessions SET account_id = ?2 WHERE installation_id = ?1",
      owner.enrolled.installation_id,
      other.enrolled.account_id,
    );
    for (const version of versions) {
      const response = await send(version, "GET", "/v1/settings", { headers: bearer(owner) });
      expect(response.status).toBe(401);
    }
  });

  const token = `tss_${"A".repeat(43)}`;
  it.each([
    undefined,
    "",
    "Bearer",
    `Bearer ${token}`,
    `bearer ${token}`,
    `Bearer  ${token}`,
    `Basic ${token}`,
    `Bearer ${token}A`,
    `Bearer tsr_${"A".repeat(43)}`,
    `Bearer tss_${"A".repeat(42)}=`,
  ])("refuses the credentials %s before it checks the body", async (authorization) => {
    const headers = authorization === undefined ? {} : { Authorization: authorization };
    for (const [method, path] of [
      ["GET", "/v1/settings"],
      ["HEAD", "/v1/settings"],
      ["DELETE", "/v1/account"],
    ] as const) {
      const [ts, sw] = [
        await send("typescript", method, path, { headers }),
        await send("swift", method, path, { headers }),
      ];
      expect(ts.status).toBe(401);
      expect(sw).toEqual(ts);
    }
  });

  const shared = "2a06:98c0:3600::103";
  it.each<[string | undefined, string | undefined]>([
    ["192.0.2.1", "example.com"],
    [undefined, "example.com"],
    [shared, "example.com"],
    [shared, "Sub.Example.COM"],
    ["2A06:98C0:3600:0:0:0:0:0103", "a"],
    ["2a06:98c0:3600::104", "example.com"],
    [shared, undefined],
    [shared, ""],
    [shared, "-example.com"],
    [shared, "example.com."],
    [shared, "exa mple.com"],
    [shared, "a".repeat(253)],
    [shared, "a".repeat(254)],
  ])("counts requests from %s and the zone %s under the same key", async (address, zone) => {
    const headers = {
      ...(address === undefined ? {} : { "CF-Connecting-IP": address }),
      ...(zone === undefined ? {} : { "CF-Worker": zone }),
    };
    for (const version of versions) await send(version, "GET", "/v1/settings", { headers });

    expect(steps).toHaveLength(2);
    expect(steps[1]).toBe(steps[0]);
  });

  it("stops at the limit without reading D1", async () => {
    const prepare = vi.fn();
    const bindings = {
      AUTH_RATE_LIMITER: { limit: async () => ({ success: false }) },
      DB: { prepare, batch: prepare },
    };
    const headers = { Authorization: `Bearer ${token}` };
    const [ts, sw] = [
      await send("typescript", "GET", "/v1/settings", { headers, bindings }),
      await send("swift", "GET", "/v1/settings", { headers, bindings }),
    ];

    expect(ts.status).toBe(429);
    expect(sw).toEqual(ts);
    expect(prepare).not.toHaveBeenCalled();
  });
});

describe("GET /v1/settings in Swift", () => {
  it.each<[string, string[], object]>([
    ["a verified device", [], { state: "active", verified: true }],
    [
      "an unverified device",
      ["UPDATE devices SET verified_at = NULL WHERE installation_id = ?1"],
      { state: "active", verified: false },
    ],
    [
      "a paused device",
      ["UPDATE devices SET state = 'disabled_by_user' WHERE installation_id = ?1"],
      { state: "disabled_by_user", verified: true },
    ],
  ])("describes %s", async (_, changes, expected) => {
    const [owner, other] = [await enrollNewDevice(), await enrollNewDevice()];
    const device = await fill(owner);
    await fill(other);
    for (const sql of changes) await run(sql, owner.enrolled.installation_id);
    const [ts, sw] = [
      await send("typescript", "GET", "/v1/settings", { headers: bearer(owner) }),
      await send("swift", "GET", "/v1/settings", { headers: bearer(owner) }),
    ];

    expect(JSON.parse(ts.text)).toEqual({
      device: { device_id: device, ...expected },
      relay_credential: { id: owner.enrolled.relay_credential_id, expires_at: null },
    });
    expect(sw).toEqual(ts);
  });

  const future = Date.now() + 3_600_000;
  it.each<[string, string, unknown]>([
    ["no device", "SELECT ?1", expect.objectContaining({ expires_at: null })],
    [
      "a revoked credential",
      "UPDATE relay_credentials SET revoked_at = 1 WHERE account_id = ?1",
      null,
    ],
    [
      "an expired credential",
      "UPDATE relay_credentials SET expires_at = 1 WHERE account_id = ?1",
      null,
    ],
    [
      "a credential that will expire",
      `UPDATE relay_credentials SET expires_at = ${future} WHERE account_id = ?1`,
      expect.objectContaining({ expires_at: new Date(future).toISOString() }),
    ],
  ])("describes an account with %s", async (_, sql, expected) => {
    const owner = await enrollNewDevice();
    await run(sql, owner.enrolled.account_id);
    const [ts, sw] = [
      await send("typescript", "GET", "/v1/settings", { headers: bearer(owner) }),
      await send("swift", "GET", "/v1/settings", { headers: bearer(owner) }),
    ];

    expect(JSON.parse(ts.text)).toEqual({ device: null, relay_credential: expected });
    expect(sw).toEqual(ts);
  });

  it("survives a stored time that JavaScript cannot represent", async () => {
    const owner = await enrollNewDevice();
    const setExpiry = (time: number | null) =>
      run(
        "UPDATE relay_credentials SET expires_at = ?2 WHERE account_id = ?1",
        owner.enrolled.account_id,
        time,
      );
    await setExpiry(8_640_000_000_000_001);
    for (const version of versions) {
      const response = await send(version, "GET", "/v1/settings", { headers: bearer(owner) });
      expect(response.status).toBe(500);
    }

    await setExpiry(8_640_000_000_000_000);
    for (const version of versions) {
      const response = await send(version, "GET", "/v1/settings", { headers: bearer(owner) });
      expect(JSON.parse(response.text).relay_credential.expires_at).toBe(
        "+275760-09-13T00:00:00.000Z",
      );
    }
  });
});

describe.each(versions)("DELETE /v1/account in %s", (version) => {
  async function proof(owner: Owner, purpose: ChallengePurpose = "delete_account", signer = owner) {
    const challenge = await challengeFor(purpose);
    const message = deleteAccountMessage(challenge, owner.enrolled.installation_id);
    return { challenge, signature: await signer.device.sign(message) };
  }
  const remove = async (owner: Owner, body: unknown) =>
    send(version, "DELETE", "/v1/account", { headers: bearer(owner), body });

  it("removes everything of the account and nothing of others", async () => {
    const [owner, other] = [await enrollNewDevice(), await enrollNewDevice()];
    const [device, otherDevice] = [await fill(owner), await fill(other)];
    expect(await counts(owner, device)).toEqual(full);

    const response = await remove(owner, await proof(owner));

    expect(response).toEqual({
      status: 204,
      headers: { "cache-control": "no-store", "x-request-id": "" },
      text: "",
    });
    expect(await counts(owner, device)).toEqual(empty);
    expect(await counts(other, otherDevice)).toEqual(full);
    const account = await env.DB.prepare("SELECT * FROM notification_accounts WHERE id = ?1")
      .bind(owner.enrolled.account_id)
      .first<{ deleted_at: number }>();
    expect(Math.abs((account?.deleted_at ?? 0) - Date.now())).toBeLessThan(10_000);
    expect(steps.slice(1)).toEqual([
      `installation account-delete:${owner.enrolled.installation_id}`,
    ]);
    const again = await send(version, "GET", "/v1/settings", { headers: bearer(owner) });
    expect(again.status).toBe(401);
  });

  it("refuses other signatures, purposes, and bodies", async () => {
    const [owner, other] = [await enrollNewDevice(), await enrollNewDevice()];
    const device = await fill(owner);
    const valid = await proof(owner);
    const bodies: [unknown, number, string?][] = [
      [await proof(owner, "session"), 401, "The challenge is invalid."],
      [await proof(owner, "delete_account", other), 401, "The signature is invalid."],
      [await proof(other), 401, "The signature is invalid."],
      [{ ...valid, signature: "" }, 401, "The signature is invalid."],
      [{ ...valid, signature: undefined }, 422, "The request body is invalid."],
      [{ ...valid, signature: "s".repeat(129) }, 422, "The request body is invalid."],
      [{ ...valid, challenge: "c".repeat(513) }, 422, "The request body is invalid."],
      [undefined, 400],
    ];
    for (const [body, status, detail] of bodies) {
      const response = await remove(owner, body);
      expect(response.status).toBe(status);
      expect(JSON.parse(response.text).detail).toBe(detail);
    }

    expect(steps.filter((step) => step.startsWith("installation"))).toEqual([]);
    expect(await counts(owner, device)).toEqual(full);
  });

  it("keeps the account and the challenge at the limit", async () => {
    const owner = await enrollNewDevice();
    const device = await fill(owner);
    const body = await proof(owner);
    const bindings = { INSTALLATION_RATE_LIMITER: { limit: async () => ({ success: false }) } };
    const options = { headers: bearer(owner), body, bindings };

    expect((await send(version, "DELETE", "/v1/account", options)).status).toBe(429);
    expect(await counts(owner, device)).toEqual(full);
    expect((await remove(owner, body)).status).toBe(204);
  });

  it("refuses a used challenge without removing anything", async () => {
    const owner = await enrollNewDevice();
    const device = await fill(owner);
    const body = await proof(owner);
    const payload = JSON.parse(atob(body.challenge.split(".")[1] ?? ""));
    await run(
      "INSERT INTO used_challenges (nonce, expires_at) VALUES (?1, ?2)",
      payload.n,
      payload.e,
    );

    expect((await remove(owner, body)).status).toBe(409);
    expect(await counts(owner, device)).toEqual(full);
  });

  it.each([
    ["UPDATE installations SET revoked_at = 1 WHERE id = ?1", "active"],
    [
      "UPDATE notification_accounts SET state = 'disabled' WHERE id = (SELECT account_id FROM installations WHERE id = ?1)",
      "disabled",
    ],
  ])("removes nothing after %s", async (sql, state) => {
    const owner = await enrollNewDevice();
    const device = await fill(owner);
    const body = await proof(owner);
    beforeWrite = () => run(sql, owner.enrolled.installation_id);

    expect((await remove(owner, body)).status).toBe(401);
    expect(await counts(owner, device)).toEqual({ ...full, state });
  });
});
