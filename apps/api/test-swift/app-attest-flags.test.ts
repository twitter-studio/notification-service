import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it, vi } from "vitest";
// The TypeScript version, which goes away: only `relays.typescript` uses it.
import { createApp } from "../src/app";
import { challengeKeyFromEnv, issueChallenge } from "../src/security/challenge";
import { enrollmentMessage, sessionMessage } from "../src/security/installation-key";
import { newDeviceKey } from "../test/helpers/device-key";
import { type fixture, policy } from "../test/security/app-attest/fixtures";
import { authorities, newAppAttestKey, type Prove } from "./support/app-attest";
import { createSwiftRelay } from "./support/relay";

const typescript = createApp({ appAttestVerifier: authorities.verifier });
const swift = createSwiftRelay({
  appAttestRoots: authorities.verifier.roots,
  gateway: () => ({
    push: async () => {
      throw new Error("No push expected");
    },
    sendDeviceVerification: async () => false,
  }),
});
type Send = (request: Request, env: Env) => Promise<Response> | Response;
const relays = {
  typescript: (request, bindings) => typescript.fetch(request, bindings, createExecutionContext()),
  swift: (request, bindings) => swift.fetch(request as never, bindings, createExecutionContext()),
} satisfies Record<string, Send>;
const versions = ["typescript", "swift"] as const;
type Version = (typeof versions)[number];
type Options = NonNullable<Parameters<typeof fixture>[0]>;

const settings = (changes: object = {}) => ({
  APP_ATTEST_POLICY: JSON.stringify({ ...policy, mode: "required", ...changes }),
});
const production = {
  ...settings({ environment: "production" }),
  PUBLIC_ENROLLMENT_ENABLED: "true",
};

let log = vi.spyOn(console, "info");
beforeEach(() => {
  log = vi.spyOn(console, "info").mockImplementation(() => {});
  log.mockClear();
});

async function post(version: Version, path: string, body: unknown, bindings: object = {}) {
  log.mockClear();
  const limiter = { limit: async () => ({ success: true }) };
  const request = new Request(`https://notification.test${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const response = await relays[version](request, {
    ...env,
    ...settings(),
    CLIENT_RATE_LIMITER: limiter,
    INSTALLATION_RATE_LIMITER: limiter,
    ...bindings,
  } as unknown as Env);
  const answer = await response.json<Record<string, unknown>>();
  const entries = log.mock.calls.map(([entry]) => entry as { event: string });
  const logged = (name: string) => entries.filter(({ event }) => event === name);
  return {
    status: response.status,
    answer,
    assertionRejections: logged("app_attest_assertion_rejected"),
    attestationRejections: logged("app_attest_attestation_rejected"),
  };
}

const challengeFor = async (purpose: "enroll" | "session") =>
  (await issueChallenge(await challengeKeyFromEnv(env), purpose)).challenge;
type Device = Awaited<ReturnType<typeof newDeviceKey>>;

async function enrollment(device: Device, prove: Prove) {
  const challenge = await challengeFor("enroll");
  const message = enrollmentMessage(challenge, device.publicKey);
  return {
    challenge,
    public_key: device.publicKey,
    signature: await device.sign(message),
    app_attest: await prove(message),
  };
}

async function renewal(device: Device, id: string, prove: Prove) {
  const challenge = await challengeFor("session");
  const message = sessionMessage(challenge, id);
  return {
    installation_id: id,
    challenge,
    signature: await device.sign(message),
    app_attest: await prove(message),
  };
}

async function enroll(version: Version, prove: Prove, bindings: object = {}) {
  const device = await newDeviceKey();
  const body = await enrollment(device, prove);
  const { status, answer } = await post(version, "/v1/enrollments", body, bindings);
  expect(status).toBe(201);
  return { device, id: answer.installation_id as string };
}

const counterOf = async (id: string) =>
  (
    await env.DB.prepare("SELECT counter FROM installation_attestations WHERE installation_id = ?1")
      .bind(id)
      .first<{ counter: number }>()
  )?.counter;

const tables = [
  "notification_accounts",
  "installations",
  "installation_attestations",
  "relay_credentials",
  "sessions",
  "used_challenges",
];
/** Every row in D1 that enrollment and renewal can write. */
const everything = async () =>
  (await env.DB.batch(tables.map((name) => env.DB.prepare(`SELECT * FROM ${name}`)))).map(
    ({ results }) => results,
  );

const rejected = (event: string, stage?: string) => (stage === undefined ? [] : [{ event, stage }]);
/**
 * Sends a request that must answer 401 without a trace in D1. Both versions log why they refused an
 * assertion; only the Swift version logs why it refused an attestation.
 */
async function expectRefusal(
  version: Version,
  path: string,
  body: unknown,
  bindings: object,
  stages: { assertion?: string; attestation?: string },
) {
  const before = await everything();
  const result = await post(version, path, body, bindings);
  expect(result.status).toBe(401);
  expect(result.answer).toMatchObject({ status: 401, title: "Unauthorized" });
  expect(result.assertionRejections).toEqual(
    rejected("app_attest_assertion_rejected", stages.assertion),
  );
  expect(result.attestationRejections).toEqual(
    rejected(
      "app_attest_attestation_rejected",
      version === "swift" ? stages.attestation : undefined,
    ),
  );
  expect(await everything()).toEqual(before);
}

describe.each(versions)("The flags and extensions of an assertion in %s", (version) => {
  /** An attested installation, and assertions of its key that the options change. */
  async function attested(options: Options) {
    const key = await newAppAttestKey();
    const { device, id } = await enroll(version, key.attest);
    const { assert } = await newAppAttestKey({ keys: key.pair, ...options });
    return { device, id, assert };
  }

  it.each([0x00, 0x80, 0xc0])("accepts the authenticator flags %i", async (assertionFlags) => {
    const { device, id, assert } = await attested({ assertionFlags });
    const body = await renewal(device, id, assert(1));
    expect((await post(version, "/v1/sessions", body)).status).toBe(201);
    expect(await counterOf(id)).toBe(1);
  });

  it.each([0x40, 0x81, 0xc1, 0xff])(
    "refuses the authenticator flags %i",
    async (assertionFlags) => {
      const { device, id, assert } = await attested({ assertionFlags });
      const body = await renewal(device, id, assert(1));
      await expectRefusal(version, "/v1/sessions", body, {}, { assertion: "authenticator" });
      expect(await counterOf(id)).toBe(0);
    },
  );

  it.each([0x00, 0x80, 0xc0])(
    "refuses a validation category of 1 with the flags %i",
    async (assertionFlags) => {
      const { device, id, assert } = await attested({ assertionFlags, category: 1 });
      const body = await renewal(device, id, assert(1));
      await expectRefusal(version, "/v1/sessions", body, {}, { assertion: "authenticator" });
    },
  );

  it("refuses a signature over the authenticator data and the hash instead of the nonce", async () => {
    const { device, id, assert } = await attested({ assertionSignatureInput: "composite" });
    const body = await renewal(device, id, assert(1));
    await expectRefusal(version, "/v1/sessions", body, {}, { assertion: "signature_check" });
  });
});

describe.each(versions)("The flags and extensions of an attestation in %s", (version) => {
  const attestation = async (options: Options) =>
    enrollment(await newDeviceKey(), (await newAppAttestKey(options)).attest);

  it.each([0x40, 0xc0])("accepts the authenticator flags %i", async (attestationFlags) => {
    const { attest } = await newAppAttestKey({ attestationFlags });
    const { id } = await enroll(version, attest);
    expect(await counterOf(id)).toBe(0);
  });

  it.each([0x41, 0xc1, 0xff])("refuses the authenticator flags %i", async (attestationFlags) => {
    const body = await attestation({ attestationFlags });
    await expectRefusal(version, "/v1/enrollments", body, {}, { attestation: "authenticator" });
  });

  it.each([0x40, 0xc0])(
    "refuses a validation category of 1 with the flags %i",
    async (attestationFlags) => {
      const body = await attestation({ attestationFlags, category: 1 });
      await expectRefusal(version, "/v1/enrollments", body, {}, { attestation: "extensions" });
    },
  );

  it("refuses a development attestation where the policy is production", async () => {
    const body = await attestation({ environment: "development" });
    await expectRefusal(version, "/v1/enrollments", body, production, {
      attestation: "authenticator",
    });
  });

  it.each([
    ["4", 4],
    ["9", 2],
  ] as const)(
    "enrolls build %s of the production app with category %i and renews its session",
    async (bundleVersion, category) => {
      const key = await newAppAttestKey({ environment: "production", bundleVersion, category });
      const { device, id } = await enroll(version, key.attest, production);
      const body = await renewal(device, id, key.assert(1));
      expect((await post(version, "/v1/sessions", body, production)).status).toBe(201);
      expect(await counterOf(id)).toBe(1);
    },
  );

  // The limit is 5 minutes. A fixture and its request take far less than the 10 seconds on each side.
  it("accepts a receipt that is 4 minutes and 50 seconds old", async () => {
    const { attest } = await newAppAttestKey({ receiptTime: new Date(Date.now() - 290_000) });
    await enroll(version, attest);
  });

  it("refuses a receipt that is 5 minutes and 10 seconds old", async () => {
    const body = await attestation({ receiptTime: new Date(Date.now() - 310_000) });
    await expectRefusal(version, "/v1/enrollments", body, {}, { attestation: "receipt_content" });
  });
});
