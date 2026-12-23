import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app";
import { notConfiguredVerificationSender } from "../src/devices/verification";
import { notConfiguredPushGateway } from "../src/notifications/push";
import { appleAppAttest } from "../src/security/app-attest/verifier";
import { challengeKeyFromEnv, issueChallenge } from "../src/security/challenge";
import { enrollmentMessage, sessionMessage } from "../src/security/installation-key";
import { createSwiftRelay } from "../src/swift/relay";
import { newDeviceKey } from "../test/helpers/device-key";

const app = createApp();
const relay = createSwiftRelay({
  appAttestVerifier: appleAppAttest,
  gateway: () => ({
    push: notConfiguredPushGateway,
    sendDeviceVerification: notConfiguredVerificationSender,
  }),
});
type Send = (request: Request, env: Env) => Promise<Response> | Response;
const versions: Record<"typescript" | "swift", Send> = {
  typescript: (request, bindings) => app.fetch(request, bindings, createExecutionContext()),
  swift: (request, bindings) => relay.fetch(request as never, bindings, createExecutionContext()),
};
const INVITE = "test-invite-code-0123456789";

async function post(
  send: Send,
  path: string,
  body: unknown,
  bindings: Record<string, unknown> = {},
) {
  const keys: string[] = [];
  const limiter = {
    limit: async ({ key }: { key: string }) => {
      keys.push(key);
      return { success: true };
    },
  };
  const response = await send(
    new Request(`https://notification.test${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
    {
      ...env,
      CLIENT_RATE_LIMITER: limiter,
      INSTALLATION_RATE_LIMITER: limiter,
      ...bindings,
    } as Env,
  );
  const text = await response.text();
  return { status: response.status, headers: response.headers, body: JSON.parse(text), keys };
}

const newChallenge = async (purpose: "enroll" | "session") =>
  (await issueChallenge(await challengeKeyFromEnv(env), purpose)).challenge;

async function enrollmentBody(device: Awaited<ReturnType<typeof newDeviceKey>>) {
  const challenge = await newChallenge("enroll");
  return {
    challenge,
    public_key: device.publicKey,
    signature: await device.sign(enrollmentMessage(challenge, device.publicKey)),
    invite_code: INVITE,
  };
}

/** Every row of an account, with random values and times replaced by their shape. */
async function rows(accountId: string) {
  const tables = {
    notification_accounts: "id",
    installations: "account_id",
    relay_credentials: "account_id",
    sessions: "account_id",
  };
  const found: Record<string, unknown> = {};
  for (const [table, column] of Object.entries(tables)) {
    const { results } = await env.DB.prepare(
      `SELECT * FROM ${table} WHERE ${column} = ?1 ORDER BY rowid`,
    )
      .bind(accountId)
      .all();
    found[table] = results.map((row) =>
      Object.fromEntries(
        Object.entries(row).map(([name, value]) => [
          name,
          /^(id|account_id|installation_id|public_key|secret_hash|token_hash)$/.test(name)
            ? String(value).length
            : name.endsWith("_at") && value !== null
              ? `${typeof value} ${Math.round((Number(value) - Date.now()) / 60_000)} minutes`
              : value,
        ]),
      ),
    );
  }
  return found;
}

describe("Enrollment and session renewal in Swift", () => {
  it("writes the same rows and returns the same fields as the TypeScript version", async () => {
    const outcomes = [];
    for (const send of Object.values(versions)) {
      const device = await newDeviceKey();
      const created = await post(send, "/v1/enrollments", await enrollmentBody(device));
      const repeated = await post(send, "/v1/enrollments", await enrollmentBody(device));
      const id = created.body.installation_id as string;
      const challenge = await newChallenge("session");
      const renewal = {
        installation_id: id,
        challenge,
        signature: await device.sign(sessionMessage(challenge, id)),
      };
      const renewed = await post(send, "/v1/sessions", renewal);
      const replayed = await post(send, "/v1/sessions", renewal);
      const all = [created, repeated, renewed, replayed];
      expect(all.map(({ status }) => status)).toEqual([201, 200, 201, 409]);
      expect(created.body.relay_secret).toMatch(/^tsr_[A-Za-z0-9_-]{43}$/);
      expect(renewed.body.session.token).toMatch(/^tss_[A-Za-z0-9_-]{43}$/);
      expect(renewed.body.session.expires_at).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
      outcomes.push({
        fields: all.map(({ body }) => [Object.keys(body), Object.keys(body.session ?? {})]),
        keys: all.map(({ keys }) => keys.map((key) => key.replace(id, "<id>"))),
        rows: await rows(created.body.account_id),
      });
    }

    expect(outcomes[1]).toEqual(outcomes[0]);
  });

  it("lets either version renew a session for an installation of the other", async () => {
    const { typescript, swift } = versions;
    for (const [first, second] of [
      [typescript, swift],
      [swift, typescript],
    ] as const) {
      const device = await newDeviceKey();
      const created = await post(first, "/v1/enrollments", await enrollmentBody(device));
      const id = created.body.installation_id as string;
      const challenge = await newChallenge("session");
      const signature = await device.sign(sessionMessage(challenge, id));

      const body = { installation_id: id, challenge, signature };
      expect((await post(second, "/v1/sessions", body)).status).toBe(201);
    }
  });

  const uuid = "3b241101-e2bb-4255-8caf-4136c566a962";
  const proof = { kind: "attestation", key_id: "A".repeat(43), data: "AA" };
  const enroll = { challenge: "c", public_key: "p", signature: "s", invite_code: INVITE };
  const renew = { installation_id: uuid, challenge: "c", signature: "s" };
  const emoji = "😀";
  it.each<[string, string, unknown, number, Record<string, unknown>?]>([
    ["a malformed challenge", "/v1/enrollments", enroll, 401],
    ["a missing challenge", "/v1/enrollments", { ...enroll, challenge: undefined }, 422],
    ["the longest challenge", "/v1/enrollments", { ...enroll, challenge: "c".repeat(512) }, 401],
    ["a long challenge", "/v1/enrollments", { ...enroll, challenge: "c".repeat(513) }, 422],
    [
      "an emoji in a key ID",
      "/v1/sessions",
      { ...renew, app_attest: { ...proof, key_id: `${emoji}${"A".repeat(42)}` } },
      401,
    ],
    [
      "an emoji in a key ID of 43 UTF-16 units",
      "/v1/sessions",
      { ...renew, app_attest: { ...proof, key_id: `${emoji}${"A".repeat(41)}` } },
      422,
    ],
    ["512 emoji", "/v1/enrollments", { ...enroll, challenge: emoji.repeat(512) }, 401],
    ["513 emoji", "/v1/enrollments", { ...enroll, challenge: emoji.repeat(513) }, 422],
    ["a long public key", "/v1/enrollments", { ...enroll, public_key: "p".repeat(129) }, 422],
    ["a long signature", "/v1/enrollments", { ...enroll, signature: "s".repeat(129) }, 422],
    ["no invite code", "/v1/enrollments", { ...enroll, invite_code: undefined }, 403],
    ["a null invite code", "/v1/enrollments", { ...enroll, invite_code: null }, 422],
    ["a wrong invite code", "/v1/enrollments", { ...enroll, invite_code: `${INVITE}x` }, 403],
    ["a long invite code", "/v1/enrollments", { ...enroll, invite_code: "i".repeat(257) }, 422],
    ["a null proof", "/v1/enrollments", { ...enroll, app_attest: null }, 422],
    ["a proof", "/v1/enrollments", { ...enroll, app_attest: proof }, 401],
    ["an unknown kind", "/v1/enrollments", { ...enroll, app_attest: { ...proof, kind: "x" } }, 422],
    ["a short key ID", "/v1/sessions", { ...renew, app_attest: { ...proof, key_id: "A" } }, 422],
    ["empty proof data", "/v1/sessions", { ...renew, app_attest: { ...proof, data: "" } }, 422],
    ["another proof field", "/v1/sessions", { ...renew, app_attest: { ...proof, x: 1 } }, 422],
    ["a malformed session challenge", "/v1/sessions", renew, 401],
    ["an installation ID that is no UUID", "/v1/sessions", { ...renew, installation_id: "x" }, 422],
    [
      "a UUID of an unknown version",
      "/v1/sessions",
      { ...renew, installation_id: uuid.replace("-4", "-9") },
      422,
    ],
    ["the nil UUID", "/v1/sessions", { ...renew, installation_id: uuid.replace(/\w/g, "0") }, 401],
    ["no code in the settings", "/v1/enrollments", enroll, 403, { ENROLLMENT_INVITE_CODE: "" }],
    ["an empty trial setting", "/v1/enrollments", enroll, 403, { PUBLIC_TRIAL: "" }],
    ["a trial setting of false", "/v1/enrollments", enroll, 403, { PUBLIC_TRIAL: false }],
    ["a trial setting of null", "/v1/enrollments", enroll, 403, { PUBLIC_TRIAL: null }],
    ["an invalid policy", "/v1/enrollments", enroll, 500, { APP_ATTEST_POLICY: "{}" }],
  ])("treats %s like the TypeScript version", async (_, path, body, status, bindings) => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const [typescript, swift] = [
      await post(versions.typescript, path, body, bindings),
      await post(versions.swift, path, body, bindings),
    ].map(({ status, body, keys, headers }) => ({
      status,
      body: { ...body, request_id: "" },
      keys,
      type: headers.get("Content-Type"),
      cache: headers.get("Cache-Control"),
    }));
    log.mockRestore();

    expect(typescript?.status).toBe(status);
    expect(swift).toEqual(typescript);
  });

  it.each([
    ["required", "production", undefined, 403],
    ["required", "production", "TRUE", 403],
    ["required", "production", "true", 401],
    ["required", "development", undefined, 401],
  ])(
    "with mode %s in %s and the switch %s answers %i",
    async (mode, environment, enabled, status) => {
      const bindings = {
        APP_ATTEST_POLICY: JSON.stringify({ mode, appId: "TESTTEAM01.com.example", environment }),
        PUBLIC_ENROLLMENT_ENABLED: enabled,
      };
      for (const send of Object.values(versions)) {
        const body = await enrollmentBody(await newDeviceKey());
        expect((await post(send, "/v1/enrollments", body, bindings)).status).toBe(status);
      }
    },
  );
});
