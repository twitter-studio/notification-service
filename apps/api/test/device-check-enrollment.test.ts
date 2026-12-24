import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../test-swift/support/app";
import { signingConfiguration } from "./helpers/apns";
import { challengeKeyFromEnv, issueChallenge } from "./helpers/challenge";
import { newDeviceKey } from "./helpers/device-key";
import { fromBase64Url, toBase64Url } from "./helpers/encoding";
import { jsonHeaders } from "./helpers/http";
import { enrollmentMessage, sessionMessage } from "./helpers/installation-key";
import { sessionOf } from "./helpers/rows";
import { fixture, policy } from "./security/app-attest/fixtures";

const INVITE = "test-invite-code-0123456789";
const { configuration, publicKey: signingPublicKey } = await signingConfiguration();
const DEVICE_CHECK_KEY = JSON.stringify({
  key_id: configuration.key_id,
  team_id: configuration.team_id,
  private_key: configuration.private_key,
});
const bindings = {
  ...env,
  APP_ATTEST_POLICY: JSON.stringify({ ...policy, mode: "required" }),
  DEVICE_CHECK_KEY,
};
const invited = {
  ...bindings,
  APP_ATTEST_POLICY: JSON.stringify({ ...policy, mode: "invite_only" }),
};
type Bindings = typeof bindings;
type Device = Awaited<ReturnType<typeof newDeviceKey>>;
type Enrolled = { account_id: string; installation_id: string; session: { token: string } };

/** What Apple answers, and what the relay asked it. */
let respond: () => Response | Promise<Response>;
let requests: Request[] = [];
let logs: string[] = [];
beforeEach(() => {
  respond = () => new Response();
  requests = [];
  logs = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    requests.push(new Request(input, init));
    return respond();
  });
  for (const level of ["log", "info", "error"] as const)
    vi.spyOn(console, level).mockImplementation((value) => {
      logs.push(typeof value === "string" ? value : JSON.stringify(value));
    });
});
afterEach(() => {
  vi.restoreAllMocks();
});

const bytesOf = (text: string) => {
  const bytes = fromBase64Url(text);
  if (!bytes) throw new Error("Base64URL expected");
  return bytes;
};
const newToken = () => toBase64Url(crypto.getRandomValues(new Uint8Array(2234)));
const challengeFor = async (purpose: "enroll" | "session") =>
  (await issueChallenge(await challengeKeyFromEnv(env), purpose)).challenge;
const post = (path: string, body: unknown, config: Bindings = bindings, app = createApp()) =>
  app.request(path, { method: "POST", headers: jsonHeaders(), body: JSON.stringify(body) }, config);

async function enroll(device: Device, change: object, config: Bindings = bindings) {
  const challenge = await challengeFor("enroll");
  const signature = await device.sign(enrollmentMessage(challenge, device.publicKey));
  const body = { challenge, public_key: device.publicKey, signature, ...change };
  return post("/v1/enrollments", body, config);
}

async function renew(device: Device, id: string, config: Bindings = bindings) {
  const challenge = await challengeFor("session");
  const signature = await device.sign(sessionMessage(challenge, id));
  return post("/v1/sessions", { installation_id: id, challenge, signature }, config);
}

const settings = (token: string, config: Bindings = bindings) =>
  createApp().request(
    "/v1/settings",
    { headers: { ...jsonHeaders(), Authorization: `Bearer ${token}` } },
    config,
  );
const stateOf = ({ publicKey }: Device) =>
  env.DB.prepare("SELECT attestation_state AS state FROM installations WHERE public_key = ?1")
    .bind(publicKey)
    .first<string>("state");

describe("Enrollment with DeviceCheck", () => {
  it("lets a device without App Attest enroll, use its session, and renew it", async () => {
    const device = await newDeviceKey();
    const response = await enroll(device, { device_check_token: newToken() });
    expect(response.status).toBe(201);
    const enrolled = await response.json<Enrolled>();
    expect(await stateOf(device)).toBe("device_check");
    expect((await settings(enrolled.session.token)).status).toBe(200);

    const renewed = await renew(device, enrolled.installation_id);
    expect(renewed.status).toBe(201);
    const { session } = await renewed.json<Enrolled>();
    expect((await settings(session.token)).status).toBe(200);
    // Apple is asked only at enrollment.
    expect(requests).toHaveLength(1);
  });

  it("asks Apple with a signed request about the same token", async () => {
    const token = newToken();
    await enroll(await newDeviceKey(), { device_check_token: token });
    const [request] = requests;
    if (!request) throw new Error("no request");
    expect(request.method).toBe("POST");
    expect(request.url).toBe(
      "https://api.development.devicecheck.apple.com/v1/validate_device_token",
    );
    const body = await request.json<Record<string, unknown>>();
    expect(Object.keys(body).sort()).toEqual(["device_token", "timestamp", "transaction_id"]);
    expect(body.device_token).toBe(btoa(String.fromCharCode(...bytesOf(token))));
    expect(body.transaction_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(Math.abs(Date.now() - Number(body.timestamp))).toBeLessThan(60_000);

    const [scheme, jwt = ""] = (request.headers.get("Authorization") ?? "").split(" ");
    expect(scheme).toBe("Bearer");
    const [header = "", claims = "", signature = ""] = jwt.split(".");
    const decode = (part: string) => JSON.parse(new TextDecoder().decode(bytesOf(part)));
    expect(decode(header)).toEqual({ alg: "ES256", kid: configuration.key_id });
    expect(decode(claims)).toEqual({ iss: configuration.team_id, iat: expect.any(Number) });
    expect(
      await crypto.subtle.verify(
        { name: "ECDSA", hash: "SHA-256" },
        signingPublicKey,
        bytesOf(signature),
        new TextEncoder().encode(`${header}.${claims}`),
      ),
    ).toBe(true);
  });

  it("asks the production service in production", async () => {
    const production = {
      ...bindings,
      APP_ATTEST_POLICY: JSON.stringify({ ...policy, mode: "required", environment: "production" }),
      PUBLIC_ENROLLMENT_ENABLED: "true",
    };
    const response = await enroll(
      await newDeviceKey(),
      { device_check_token: newToken() },
      production,
    );
    expect(response.status).toBe(201);
    expect(requests[0]?.url).toBe("https://api.devicecheck.apple.com/v1/validate_device_token");
  });

  it("accepts a token once, whichever key uses it", async () => {
    const token = newToken();
    expect((await enroll(await newDeviceKey(), { device_check_token: token })).status).toBe(201);
    const other = await newDeviceKey();
    const reused = await enroll(other, { device_check_token: token });
    expect(reused.status).toBe(409);
    expect((await reused.json<{ detail: string }>()).detail).toContain("DeviceCheck token");
    expect(await stateOf(other)).toBeNull();
  });

  it("lets one of two concurrent enrollments use a token", async () => {
    const token = newToken();
    const devices = await Promise.all([newDeviceKey(), newDeviceKey()]);
    const responses = await Promise.all(
      devices.map((device) => enroll(device, { device_check_token: token })),
    );
    expect(responses.map(({ status }) => status).sort()).toEqual([201, 409]);
    const states = await Promise.all(devices.map(stateOf));
    expect(states.filter((state) => state !== null)).toEqual(["device_check"]);
  });

  it("returns the same account for the same key and a new token", async () => {
    const device = await newDeviceKey();
    const first = await (await enroll(device, { device_check_token: newToken() })).json<Enrolled>();
    const again = await enroll(device, { device_check_token: newToken() });
    expect(again.status).toBe(200);
    expect((await again.json<Enrolled>()).account_id).toBe(first.account_id);
    expect(await sessionOf(first.session.token)).toBeNull();
    expect((await enroll(device, {})).status).toBe(401);
  });

  it.each([
    [400, 401],
    [401, 503],
    [403, 503],
    [429, 503],
    [500, 503],
    [204, 503],
  ])("does not enroll if Apple answers %i", async (status, expected) => {
    respond = () => new Response(null, { status });
    const device = await newDeviceKey();
    const response = await enroll(device, { device_check_token: newToken() });
    expect(response.status).toBe(expected);
    expect(await stateOf(device)).toBeNull();
    expect(logs.some((line) => line.includes(`"status":${status}`))).toBe(true);
  });

  it("does not enroll if Apple cannot be reached, and keeps the token usable", async () => {
    respond = () => Promise.reject(new Error("private-canary"));
    const [device, token] = [await newDeviceKey(), newToken()];
    expect((await enroll(device, { device_check_token: token })).status).toBe(503);
    expect(logs.join()).not.toContain("private-canary");
    respond = () => new Response();
    expect((await enroll(device, { device_check_token: token })).status).toBe(201);
  });

  it("asks Apple only for a request signed with the installation key", async () => {
    const [device, other] = [await newDeviceKey(), await newDeviceKey()];
    const challenge = await challengeFor("enroll");
    const response = await post("/v1/enrollments", {
      challenge,
      public_key: device.publicKey,
      signature: await other.sign(enrollmentMessage(challenge, device.publicKey)),
      device_check_token: newToken(),
    });
    expect(response.status).toBe(401);
    expect(requests).toEqual([]);
  });

  it("keeps the token and the key out of logs and D1", async () => {
    const token = newToken();
    await enroll(await newDeviceKey(), { device_check_token: token });
    respond = () => new Response(token, { status: 400 });
    await enroll(await newDeviceKey(), { device_check_token: token });
    const { results } = await env.DB.prepare("SELECT * FROM used_challenges").all();
    const written = logs.join() + JSON.stringify(results);
    expect(written).not.toContain(token.slice(0, 40));
    expect(written).not.toContain(configuration.key_id);
    expect(written).not.toContain("PRIVATE KEY");
  });
});

describe("Without the DeviceCheck key", () => {
  it("rejects new enrollments but keeps the existing ones", async () => {
    const off = { ...bindings, DEVICE_CHECK_KEY: "" };
    const device = await newDeviceKey();
    const enrolled = await (
      await enroll(device, { device_check_token: newToken() })
    ).json<Enrolled>();
    expect((await settings(enrolled.session.token, off)).status).toBe(200);
    expect((await renew(device, enrolled.installation_id, off)).status).toBe(201);
    requests = [];
    const refused = await enroll(await newDeviceKey(), { device_check_token: newToken() }, off);
    expect(refused.status).toBe(401);
    expect(requests).toEqual([]);
  });

  it("enrolls an invited device as pending", async () => {
    const device = await newDeviceKey();
    const change = { device_check_token: newToken(), invite_code: INVITE };
    const response = await enroll(device, change, { ...invited, DEVICE_CHECK_KEY: "" });
    expect(response.status).toBe(201);
    expect(await stateOf(device)).toBe("pending");
  });

  it.each(["{", "{}", JSON.stringify({ ...JSON.parse(DEVICE_CHECK_KEY), extra: 1 })])(
    "answers 503 for the malformed key %s",
    async (key) => {
      const config = { ...bindings, DEVICE_CHECK_KEY: key };
      const response = await enroll(
        await newDeviceKey(),
        { device_check_token: newToken() },
        config,
      );
      expect(response.status).toBe(503);
      expect(logs.join()).toContain("device_check_configuration_invalid");
    },
  );
});

describe("DeviceCheck and stronger rules", () => {
  it("still needs the invitation code where one is required", async () => {
    const change = { device_check_token: newToken() };
    expect((await enroll(await newDeviceKey(), change, invited)).status).toBe(403);
    expect(requests).toEqual([]);
  });

  it("does not fall back to an invitation after Apple refuses the token", async () => {
    respond = () => new Response(null, { status: 400 });
    const change = { device_check_token: newToken(), invite_code: INVITE };
    expect((await enroll(await newDeviceKey(), change, invited)).status).toBe(401);
  });

  it("promotes an invited installation and ends its earlier sessions", async () => {
    const device = await newDeviceKey();
    const pending = await (await enroll(device, { invite_code: INVITE }, invited)).json<Enrolled>();
    expect((await settings(pending.session.token)).status).toBe(401);
    expect((await renew(device, pending.installation_id)).status).toBe(401);
    const response = await enroll(device, { device_check_token: newToken() });
    expect(response.status).toBe(200);
    expect(await stateOf(device)).toBe("device_check");
    expect(await sessionOf(pending.session.token)).toBeNull();
  });

  it("does not replace App Attest for an installation that has it", async () => {
    const device = await newDeviceKey();
    const challenge = await challengeFor("enroll");
    const message = enrollmentMessage(challenge, device.publicKey);
    const test = await fixture({ clientData: new TextEncoder().encode(message) });
    const proof = {
      kind: "attestation",
      key_id: toBase64Url(test.input.keyId),
      data: toBase64Url(test.input.object),
    };
    const body = {
      challenge,
      public_key: device.publicKey,
      signature: await device.sign(message),
      app_attest: proof,
      device_check_token: newToken(),
    };
    const app = createApp({ appAttestVerifier: test.verifier });
    const response = await post("/v1/enrollments", body, bindings, app);
    expect(response.status).toBe(201);
    const { installation_id: id } = await response.json<Enrolled>();
    expect(await stateOf(device)).toBe("verified");
    expect((await enroll(device, { device_check_token: newToken() })).status).toBe(401);
    expect((await renew(device, id)).status).toBe(401);
    expect(await stateOf(device)).toBe("verified");
    expect(requests).toEqual([]);
  });

  it("lets App Attest replace DeviceCheck and ends the earlier sessions", async () => {
    const device = await newDeviceKey();
    const first = await (await enroll(device, { device_check_token: newToken() })).json<Enrolled>();
    const challenge = await challengeFor("session");
    const message = sessionMessage(challenge, first.installation_id);
    const test = await fixture({ clientData: new TextEncoder().encode(message) });
    const body = {
      installation_id: first.installation_id,
      challenge,
      signature: await device.sign(message),
      app_attest: {
        kind: "attestation",
        key_id: toBase64Url(test.input.keyId),
        data: toBase64Url(test.input.object),
      },
    };
    const app = createApp({ appAttestVerifier: test.verifier });
    expect((await post("/v1/sessions", body, bindings, app)).status).toBe(201);
    expect(await stateOf(device)).toBe("verified");
    expect(await sessionOf(first.session.token)).toBeNull();
    expect((await renew(device, first.installation_id)).status).toBe(401);
  });

  it("does not check the token if the App Attest proof is invalid", async () => {
    const response = await enroll(await newDeviceKey(), {
      app_attest: { kind: "attestation", key_id: "A".repeat(43), data: "AA" },
      device_check_token: newToken(),
    });
    expect(response.status).toBe(401);
    expect(requests).toEqual([]);
  });
});
