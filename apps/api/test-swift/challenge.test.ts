import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app";
import { challengeKeyFromEnv, verifyChallenge } from "../src/security/challenge";
import { toBase64Url } from "../src/security/encoding";
import swift from "./support/entry";
import { expectSame } from "./support/recorded";

const typescript = createApp();

/** Sends the same request to both versions with a limiter that records its keys. */
async function both(init: RequestInit, bindings: Record<string, unknown> = {}, allowed = true) {
  const observe = async (send: (request: Request, env: Env) => Promise<Response> | Response) => {
    const keys: string[] = [];
    const limit = async ({ key }: { key: string }) => {
      keys.push(key);
      return { success: allowed };
    };
    const logs: unknown[] = [];
    const spies = (["log", "info", "error"] as const).map((level) =>
      vi.spyOn(console, level).mockImplementation((value) => void logs.push(value)),
    );
    const response = await send(
      new Request("https://notification.test/v1/enrollments/challenge", {
        method: "POST",
        ...init,
      }),
      { ...env, CLIENT_RATE_LIMITER: { limit }, ...bindings } as Env,
    );
    const text = await response.text();
    for (const spy of spies) spy.mockRestore();
    const id = response.headers.get("X-Request-Id") ?? "";
    const headers = Object.fromEntries(response.headers);
    const hidden = JSON.stringify({ status: response.status, headers, text, keys, logs });
    return { response, text, shape: JSON.parse(hidden.replaceAll(id, "<request id>")) };
  };
  const context = createExecutionContext();
  return {
    ts: await observe((request, bindings) => typescript.fetch(request, bindings, context)),
    swift: await observe((request, bindings) => swift.fetch(request as never, bindings, context)),
  };
}

const json = { "Content-Type": "application/json" };
const enroll = JSON.stringify({ purpose: "enroll" });

describe("POST /v1/enrollments/challenge in Swift", () => {
  it.each(["enroll", "session", "relay_credential", "device", "delete_account"] as const)(
    "issues a challenge for %s that the TypeScript version accepts",
    async (purpose) => {
      const before = Date.now();
      const { ts, swift } = await both({ headers: json, body: JSON.stringify({ purpose }) });
      const issued = JSON.parse(swift.text) as { challenge: string; expires_at: string };

      const verified = await verifyChallenge(
        await challengeKeyFromEnv(env),
        issued.challenge,
        purpose,
      );
      expect(verified.expiresAt.toISOString()).toBe(issued.expires_at);
      expect(verified.expiresAt.getTime() - before).toBeGreaterThanOrEqual(300_000);
      expect(verified.expiresAt.getTime() - Date.now()).toBeLessThanOrEqual(300_000);
      expectSame(Object.keys(issued), Object.keys(JSON.parse(ts.text)));
      const decode = (text: string) =>
        Object.keys(JSON.parse(atob((JSON.parse(text).challenge as string).split(".")[1] ?? "")));
      expectSame(decode(swift.text), decode(ts.text));
      expectSame({ ...swift.shape, text: "" }, { ...ts.shape, text: "" });
    },
  );

  it("takes each nonce from the runtime's secure random numbers", async () => {
    const nonce = async () => {
      const { swift } = await both({ headers: json, body: enroll });
      const [, payload = ""] = (JSON.parse(swift.text).challenge as string).split(".");
      return JSON.parse(atob(payload)).n as string;
    };
    expect(await nonce()).not.toBe(await nonce());

    const random = vi.spyOn(crypto, "getRandomValues").mockImplementation((array) => {
      (array as unknown as Uint8Array).fill(7);
      return array;
    });
    const fixed = await nonce();
    random.mockRestore();
    expect(fixed).toBe(toBase64Url(new Uint8Array(32).fill(7)));
  });

  it("hides why a body could not be read", async () => {
    const answers = [];
    const logs: unknown[] = [];
    const spies = (["log", "info", "error"] as const).map((level) =>
      vi.spyOn(console, level).mockImplementation((value) => void logs.push(value)),
    );
    for (const send of [typescript.fetch, swift.fetch]) {
      const request = new Request("https://notification.test/v1/enrollments/challenge", {
        method: "POST",
        headers: json,
        body: new ReadableStream({
          pull: (controller) => controller.error(new Error("secret")),
        }),
      });
      const response = await send(request as never, env, createExecutionContext());
      const { request_id: id, ...body } = await response.json<Record<string, unknown>>();
      expect(response.headers.get("X-Request-Id")).toBe(id);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      answers.push({ status: response.status, body });
    }
    for (const spy of spies) spy.mockRestore();

    expect(answers[0]?.status).toBe(500);
    expectSame(answers[1], answers[0]);
    expect(JSON.stringify(logs)).not.toContain("secret");
  });

  it("refuses JSON nested so deeply that it could exhaust the Wasm stack", async () => {
    const nested = (depth: number) =>
      `{"purpose":"enroll","x":${"[".repeat(depth)}${"]".repeat(depth)}}`;

    expect((await both({ headers: json, body: nested(100) })).swift.response.status).toBe(200);
    expect((await both({ headers: json, body: nested(1500) })).swift.response.status).toBe(400);
  });

  it.each<[string, HeadersInit, BodyInit | null, number]>([
    ["malformed JSON", json, "{", 400],
    ["an empty body", json, "", 400],
    ["no body", json, null, 400],
    ["no body and no type", {}, null, 422],
    ["a body without a type", {}, new TextEncoder().encode(enroll), 415],
    ["text", { "Content-Type": "text/plain" }, enroll, 415],
    ["a type that only starts like JSON", { "Content-Type": "application/jsonp" }, enroll, 415],
    ["a space before the semicolon", { "Content-Type": "application/json ;a=b" }, enroll, 415],
    ["an empty parameter", { "Content-Type": "application/json;" }, enroll, 415],
    ["a parameter without a value", { "Content-Type": "application/json; a=" }, enroll, 415],
    ["a comma", { "Content-Type": "application/json; a=b, c" }, enroll, 400],
    [
      "an unclosed quote before a comma",
      { "Content-Type": 'application/json; a="b,c' },
      enroll,
      400,
    ],
    ["a quoted comma", { "Content-Type": 'application/json; a="b,c"' }, enroll, 200],
    ["a charset", { "Content-Type": "Application/JSON; charset=utf-8" }, enroll, 200],
    ["a suffix", { "Content-Type": "application/a.b-c+json" }, enroll, 200],
    ["a digit in the suffix", { "Content-Type": "application/v1+json" }, enroll, 415],
    ["a byte order mark", json, `\uFEFF${enroll}`, 200],
    ["another field", json, '{"purpose":"enroll","x":[{}]}', 200],
    ["a repeated field", json, '{"purpose":"x","purpose":"enroll"}', 200],
    ["an unknown purpose", json, '{"purpose":"Enroll"}', 422],
    ["a missing purpose", json, "{}", 422],
    ["a purpose of another type", json, '{"purpose":["enroll"]}', 422],
    ["an array", json, "[]", 422],
    ["null", json, "null", 422],
  ])("treats %s like the TypeScript version", async (_, headers, body, status) => {
    const { ts, swift } = await both({ headers, body });

    expect(ts.response.status).toBe(status);
    if (status === 200) expectSame({ ...swift.shape, text: "" }, { ...ts.shape, text: "" });
    else expectSame(swift.shape, ts.shape);
  });

  it.each([
    "192.0.2.1",
    "2001:db8:1:2::1",
    "2001:db8:1:2::1e",
    "2001:0db8:0001:0002:0:0:0:1",
    "2001:db8:1:3::1",
    "0:0:0:0:0:ffff:192.0.2.1",
    "::ffff:192.0.2.2",
    "0:0:0:0:0:0:0:1",
    "::2",
    "::192.0.2.2",
    "2001:DB8:0001:2:ffff:ffff:ffff:ffff",
    "2001:db8:1:2:0:0:192.0.2.1",
    "::ffff:192.0.2.1",
    "::FFFF:c000:201",
    "64:ff9b::192.0.2.1",
    "::192.0.2.1",
    "::",
    "::1",
    "1::",
    "1:2:3:4:5:6:7::",
    "1:2:3:4:5:6:7:8::",
    "2001:db8::1::2",
    ":::",
    ":",
    "1:2:3",
    "1.2.3.4::",
    "::ffff:192.0.2.256",
    "::ffff:1.2.3",
    "::12345",
    "::g",
    "1:2:3:4:5:6:7:8:9",
    undefined,
  ])("counts %s under the same key", async (address) => {
    const headers = { ...json, ...(address === undefined ? {} : { "CF-Connecting-IP": address }) };
    const { ts, swift } = await both({ headers, body: enroll });

    expect(ts.shape.keys).toHaveLength(1);
    expectSame(swift.shape.keys, ts.shape.keys);
  });

  it("returns 429 over the limit", async () => {
    const { ts, swift } = await both({ headers: json, body: enroll }, {}, false);

    expect(ts.response.status).toBe(429);
    expectSame(swift.shape, ts.shape);
  });

  const deviceKey = Object.values(
    (JSON.parse(env.DEVICE_TOKEN_KEYS) as { keys: Record<string, string> }).keys,
  )[0];
  const signingKey = env.CHALLENGE_SIGNING_KEY;
  it.each<[string, Record<string, unknown>, number]>([
    ["a missing key", { CHALLENGE_SIGNING_KEY: undefined }, 500],
    ["an empty key", { CHALLENGE_SIGNING_KEY: "" }, 500],
    ["a short key", { CHALLENGE_SIGNING_KEY: "c2hvcnQ=" }, 500],
    ["a key that is not Base64", { CHALLENGE_SIGNING_KEY: "not base64!" }, 500],
    ["a key with too much padding", { CHALLENGE_SIGNING_KEY: `${signingKey}=` }, 500],
    ["a key without padding", { CHALLENGE_SIGNING_KEY: signingKey.replace("=", "") }, 200],
    ["the fingerprint key", { CHALLENGE_SIGNING_KEY: env.DEVICE_TOKEN_FINGERPRINT_KEY }, 500],
    ["a device token key", { CHALLENGE_SIGNING_KEY: deviceKey }, 500],
    ["malformed checks", { DEVICE_TOKEN_KEY_CHECKS: "{" }, 500],
    ["checks without a fingerprint", { DEVICE_TOKEN_KEY_CHECKS: '{"keys":{}}' }, 500],
    ["checks without keys", { DEVICE_TOKEN_KEY_CHECKS: '{"fingerprint":""}' }, 500],
    [
      "checks with an invalid key ID",
      { DEVICE_TOKEN_KEY_CHECKS: '{"fingerprint":"","keys":{"a b":""}}' },
      500,
    ],
    ["a missing limiter", { CLIENT_RATE_LIMITER: undefined }, 500],
  ])("treats %s like the TypeScript version", async (_, bindings, status) => {
    const { ts, swift } = await both({ headers: json, body: enroll }, bindings);

    expect(ts.response.status).toBe(status);
    if (status === 200) expectSame({ ...swift.shape, text: "" }, { ...ts.shape, text: "" });
    else expectSame(swift.shape, ts.shape);
  });
});
