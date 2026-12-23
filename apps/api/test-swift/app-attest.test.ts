import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { decode, encode } from "cborg";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app";
import { notConfiguredVerificationSender } from "../src/devices/verification";
import { notConfiguredPushGateway } from "../src/notifications/push";
import { challengeKeyFromEnv, issueChallenge } from "../src/security/challenge";
import { loadDeviceTokenKeys } from "../src/security/device-token";
import { fromBase64Url, toBase64Url } from "../src/security/encoding";
import { enrollmentMessage, sessionMessage } from "../src/security/installation-key";
import { newDeviceKey } from "../test/helpers/device-key";
import { fixture, newAuthorities, policy } from "../test/security/app-attest/fixtures";
import { authorities, newAppAttestKey, type Proof, type Prove } from "./support/app-attest";
import deployed from "./support/entry";
import { expectSame } from "./support/recorded";
import { createSwiftRelay } from "./support/relay";

const gateway = () => ({
  push: notConfiguredPushGateway,
  sendDeviceVerification: notConfiguredVerificationSender,
});
const typescript = createApp({ appAttestVerifier: authorities.verifier });
const swift = createSwiftRelay({ appAttestRoots: authorities.verifier.roots, gateway });
type Send = (request: Request, env: Env) => Promise<Response> | Response;
const relays = {
  typescript: (request, bindings) => typescript.fetch(request, bindings, createExecutionContext()),
  swift: (request, bindings) => swift.fetch(request as never, bindings, createExecutionContext()),
} satisfies Record<string, Send>;
const versions = ["typescript", "swift"] as const;
type Version = (typeof versions)[number];

const settings = (changes: object = {}) => ({
  APP_ATTEST_POLICY: JSON.stringify({ ...policy, mode: "required", ...changes }),
});
const inviteOnly = settings({ mode: "invite_only" });
const invite_code = "test-invite-code-0123456789";

let log = vi.spyOn(console, "info");
beforeEach(() => {
  log = vi.spyOn(console, "info").mockImplementation(() => {});
  log.mockClear();
});

async function post(send: Send, path: string, body: unknown, bindings: object = {}) {
  log.mockClear();
  const limiter = { limit: async () => ({ success: true }) };
  const request = new Request(`https://notification.test${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const response = await send(request, {
    ...env,
    ...settings(),
    CLIENT_RATE_LIMITER: limiter,
    INSTALLATION_RATE_LIMITER: limiter,
    ...bindings,
  } as unknown as Env);
  const { request_id, ...answer } = await response.json<Record<string, unknown>>();
  const entries = log.mock.calls.map(([entry]) => entry as { event: string });
  return {
    status: response.status,
    answer,
    rejections: entries.filter(({ event }) => event === "app_attest_assertion_rejected"),
    attestationRejections: entries.filter(
      ({ event }) => event === "app_attest_attestation_rejected",
    ),
  };
}

const challengeFor = async (purpose: "enroll" | "session") =>
  (await issueChallenge(await challengeKeyFromEnv(env), purpose)).challenge;
type Device = Awaited<ReturnType<typeof newDeviceKey>>;

async function enrollment(device: Device, prove?: Prove) {
  const challenge = await challengeFor("enroll");
  const message = enrollmentMessage(challenge, device.publicKey);
  return {
    challenge,
    public_key: device.publicKey,
    signature: await device.sign(message),
    ...(prove && { app_attest: await prove(message) }),
  };
}

async function renewal(device: Device, id: string, prove?: Prove) {
  const challenge = await challengeFor("session");
  const message = sessionMessage(challenge, id);
  return {
    installation_id: id,
    challenge,
    signature: await device.sign(message),
    ...(prove && { app_attest: await prove(message) }),
  };
}

async function enroll(version: Version, prove?: Prove, bindings: object = {}, extra: object = {}) {
  const device = await newDeviceKey();
  const body = { ...(await enrollment(device, prove)), ...extra };
  const { status, answer } = await post(relays[version], "/v1/enrollments", body, bindings);
  expect(status).toBe(201);
  return { device, id: answer.installation_id as string, accountId: answer.account_id as string };
}

const stored = (id: string) =>
  env.DB.prepare("SELECT * FROM installation_attestations WHERE installation_id = ?1")
    .bind(id)
    .first<{ key_id: string; public_key: string; counter: number; receipt_ciphertext: string }>();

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

/** The rows of an installation, with random values and times replaced by their shape. */
async function rows(id: string) {
  const query = (sql: string) => env.DB.prepare(sql).bind(id).all();
  const found = [
    await query("SELECT * FROM installations WHERE id = ?1"),
    await query("SELECT * FROM installation_attestations WHERE installation_id = ?1"),
    await query("SELECT * FROM sessions WHERE installation_id = ?1 ORDER BY rowid"),
  ];
  return found.map(({ results }) =>
    results.map((row) =>
      Object.fromEntries(
        Object.entries(row).map(([name, value]) => {
          if (name === "receipt_ciphertext") return [name, String(value).split(".").slice(0, 2)];
          if (/^(id|account_id|installation_id|key_id|public_key|token_hash)$/.test(name))
            return [name, String(value).length];
          if (name.endsWith("_at") && value !== null)
            return [name, Math.round((Number(value) - Date.now()) / 60_000)];
          return [name, value];
        }),
      ),
    ),
  );
}

/**
 * Sends a request that both versions must refuse in the same way without a trace in D1. Only the Swift
 * version logs why it refused an attestation, which this returns.
 */
async function expectRefusal(
  path: string,
  body: unknown,
  bindings: object,
  status: number,
  stage?: string,
) {
  const before = await everything();
  const [expected, actual] = [
    await post(relays.typescript, path, body, bindings),
    await post(relays.swift, path, body, bindings),
  ];
  expect(expected.status).toBe(status);
  expect(expected.rejections).toEqual(
    stage === undefined ? [] : [{ event: "app_attest_assertion_rejected", stage }],
  );
  const { attestationRejections, ...rest } = actual;
  expectSame({ ...rest, attestationRejections: [] }, expected);
  expect(await everything()).toEqual(before);
  return attestationRejections;
}

/** Changes the bytes of a proof. */
const altered =
  (prove: Prove, change: (bytes: Uint8Array) => Uint8Array): Prove =>
  async (message) => {
    const proof = await prove(message);
    return { ...proof, data: toBase64Url(change(fromBase64Url(proof.data) as never) as never) };
  };
/** Changes the decoded CBOR of a proof. */
const edited = (prove: Prove, change: (map: Map<string, unknown>) => void) =>
  altered(prove, (bytes) => {
    const map = decode(bytes, { useMaps: true }) as Map<string, unknown>;
    change(map);
    return encode(map);
  });
const statement = (map: Map<string, unknown>) => map.get("attStmt") as Map<string, unknown>;
const flip = (bytes: unknown, index: number) => {
  const copy = new Uint8Array(bytes as Uint8Array);
  copy.set([(copy.at(index) ?? 0) ^ 1], index < 0 ? copy.length + index : index);
  return copy;
};
const raw =
  (kind: Proof["kind"], keyId: string, bytes: Uint8Array): Prove =>
  async () => ({ kind, key_id: keyId, data: toBase64Url(bytes as never) });

describe("App Attest in Swift", () => {
  it("answers and writes like the TypeScript version, from enrollment to key replacement", async () => {
    const outcomes = [];
    for (const version of versions) {
      const [first, second] = [await newAppAttestKey(), await newAppAttestKey()];
      const { device, id } = await enroll(version, first.attest);
      const states = [await rows(id)];
      const steps = [
        ["/v1/sessions", await renewal(device, id, first.assert(1))],
        ["/v1/enrollments", await enrollment(device, first.assert(7))],
        ["/v1/sessions", await renewal(device, id, second.attest)],
        ["/v1/sessions", await renewal(device, id, first.assert(8))],
        ["/v1/sessions", await renewal(device, id, second.assert(0xffff_ffff))],
      ] as const;
      const answers = [];
      for (const [path, body] of steps) {
        const { status, answer, rejections } = await post(relays[version], path, body);
        const session = Object.keys((answer.session as object) ?? {});
        answers.push([status, Object.keys(answer), session, answer.detail, rejections]);
        states.push(await rows(id));
      }
      expect(answers.map(([status]) => status)).toEqual([201, 200, 201, 428, 201]);
      expect(await stored(id)).toMatchObject({ key_id: second.id, counter: 0xffff_ffff });
      const { point } = await second.forMessage("");
      expect((await stored(id))?.public_key).toBe(toBase64Url(point as never));
      outcomes.push({ answers, states });
    }
    expectSame(outcomes[1], outcomes[0]);
  });

  it.each([
    ["typescript", "swift"],
    ["swift", "typescript"],
  ] as const)("continues in %s what the other version attested", async (first, second) => {
    const [key, replacement] = [await newAppAttestKey(), await newAppAttestKey()];
    const { device, id } = await enroll(first, key.attest);
    for (const prove of [key.assert(1), replacement.attest, replacement.assert(1)]) {
      const body = await renewal(device, id, prove);
      expect((await post(relays[second], "/v1/sessions", body)).status).toBe(201);
    }
    const body = await renewal(device, id, replacement.assert(2));
    expect((await post(relays[first], "/v1/sessions", body)).status).toBe(201);
  });

  it("promotes an invited installation, after which it needs a proof", async () => {
    for (const version of versions) {
      const { device, id } = await enroll(version, undefined, inviteOnly, { invite_code });
      const key = await newAppAttestKey();
      const renew = async (prove?: Prove) =>
        (await post(relays[version], "/v1/sessions", await renewal(device, id, prove), inviteOnly))
          .status;
      expect(await renew(key.assert(1))).toBe(428);
      expect(await renew(key.attest)).toBe(201);
      expect(await renew()).toBe(401);
      expect(await renew(key.assert(1))).toBe(201);
    }
  });

  it("encrypts the receipt to the same bytes as the TypeScript version", async () => {
    // With one nonce, equal bytes mean that each version could open what the other sealed. Neither version
    // reads receipts yet.
    const nonce = new Uint8Array(12).fill(9);
    const random = crypto.getRandomValues.bind(crypto);
    vi.spyOn(crypto, "getRandomValues").mockImplementation((array) => {
      if (array?.byteLength !== nonce.length) return random(array);
      (array as unknown as Uint8Array).set(nonce);
      return array;
    });
    const key = await newAppAttestKey();
    let receipt: Uint8Array | undefined;
    const body = await enrollment(await newDeviceKey(), async (message) => {
      const test = await key.forMessage(message);
      receipt = test.receipt;
      return { kind: "attestation", key_id: key.id, data: toBase64Url(test.input.object) };
    });
    const sealed = [];
    for (const version of versions) {
      const { status, answer } = await post(relays[version], "/v1/enrollments", body);
      expect(status).toBe(201);
      sealed.push((await stored(answer.installation_id as string))?.receipt_ciphertext ?? "");
      for (const name of [...tables].reverse()) await env.DB.prepare(`DELETE FROM ${name}`).run();
    }
    vi.mocked(crypto.getRandomValues).mockRestore();
    expect(sealed[1]).toBe(sealed[0]);

    const [format, encryptionKeyId = "", data = ""] = (sealed[1] ?? "").split(".");
    expect([format, encryptionKeyId]).toEqual(["ar1", "test-1"]);
    const bytes = fromBase64Url(data) ?? new Uint8Array();
    expect(bytes.slice(0, 12)).toEqual(nonce);
    const { keys } = await loadDeviceTokenKeys(env);
    const open = (keyId: string) =>
      crypto.subtle.decrypt(
        {
          name: "AES-GCM",
          iv: bytes.slice(0, 12),
          additionalData: new TextEncoder().encode(
            JSON.stringify(["twitter-studio/app-attest-receipt", "ar1", encryptionKeyId, keyId]),
          ),
        },
        keys.get(encryptionKeyId) as CryptoKey,
        bytes.slice(12),
      );
    expect(new Uint8Array(await open(key.id))).toEqual(receipt);
    await expect(open("A".repeat(43))).rejects.toThrow();
  });

  it("answers 500 if the receipt cannot be encrypted", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const body = await enrollment(await newDeviceKey(), (await newAppAttestKey()).attest);
    await expectRefusal("/v1/enrollments", body, { DEVICE_TOKEN_KEYS: "{}" }, 500);
  });
});

describe("An attestation that both versions refuse", () => {
  type Key = Awaited<ReturnType<typeof newAppAttestKey>>;
  const minutes = (count: number) => new Date(Date.now() + count * 60_000);
  it.each<
    [
      name: string,
      stage: string | undefined,
      options: Parameters<typeof fixture>[0],
      prove?: ((key: Key) => Prove) | undefined,
      appPolicy?: object,
    ]
  >([
    ["another app", "authenticator", {}, undefined, { appId: "OTHERTEAM1.com.example.attest" }],
    ["another environment", "authenticator", { environment: "production" }],
    ["a distribution outside of development", "extensions", { category: 4 }],
    ["flags of an assertion", "authenticator", { attestationFlags: 0 }],
    ["an old receipt", "receipt_content", { receiptTime: minutes(-5.1) }],
    ["a receipt from the future", "receipt_content", { receiptTime: minutes(1.1) }],
    ["another challenge", "nonce", {}, (key) => () => key.attest("another message")],
    [
      "another key ID",
      "public_key",
      {},
      ({ attest }) => replaced(attest, { key_id: "A".repeat(43) }),
    ],
    [
      "a key ID with unused bits",
      undefined,
      {},
      ({ attest }) => replaced(attest, { key_id: "B".repeat(43) }),
    ],
    ["padded Base64", undefined, {}, ({ attest }) => replaced(attest, { data: "AA==" })],
    [
      "an assertion's bytes",
      "format",
      {},
      ({ assert }) => replaced(assert(1), { kind: "attestation" }),
    ],
    [
      "a changed leaf",
      "certificate",
      {},
      ({ attest }) => edited(attest, (map) => change(map, "x5c", 0)),
    ],
    [
      "a changed intermediate",
      "certificate",
      {},
      ({ attest }) => edited(attest, (map) => change(map, "x5c", 1)),
    ],
    [
      "a changed receipt",
      "receipt_signature",
      {},
      ({ attest }) => edited(attest, (map) => change(map, "receipt")),
    ],
    [
      "a counter",
      "authenticator",
      {},
      ({ attest }) => edited(attest, (map) => changeData(map, 36)),
    ],
    [
      "another credential ID",
      "public_key",
      {},
      ({ attest }) => edited(attest, (map) => changeData(map, 55)),
    ],
    [
      "another format",
      "format",
      {},
      ({ attest }) => edited(attest, (map) => map.set("fmt", "packed")),
    ],
    ["another field", "format", {}, ({ attest }) => edited(attest, (map) => map.set("x", 1))],
    [
      "a trailing byte",
      "format",
      {},
      ({ attest }) => altered(attest, (bytes) => new Uint8Array([...bytes, 0])),
    ],
    [
      "a missing byte",
      "format",
      {},
      ({ attest }) => altered(attest, (bytes) => bytes.slice(0, -1)),
    ],
    ["64 KiB of nested arrays", "format", {}, filled(0x81)],
    ["64 KiB of nested maps", "format", {}, filled(0xa1)],
    ["64 KiB of zeros", "format", {}, filled(0)],
    [
      "a length of 4 GiB",
      "format",
      {},
      ({ id }) => raw("attestation", id, new Uint8Array([0x5a, ...Array(4).fill(255)])),
    ],
    [
      "a length of 2^63",
      "format",
      {},
      ({ id }) => raw("attestation", id, new Uint8Array([0x5b, 128, ...Array(7).fill(0)])),
    ],
    [
      "nested DER as the leaf",
      "certificate",
      {},
      ({ attest }) => edited(attest, (map) => nest(map, "x5c", 0x30)),
    ],
    [
      "nested BER as the receipt",
      "receipt_format",
      {},
      ({ attest }) => edited(attest, (map) => nest(map, "receipt", 0x30, 0x80)),
    ],
  ])("with %s", async (_, stage, options, prove, appPolicy) => {
    const key = await newAppAttestKey(options);
    const body = await enrollment(await newDeviceKey(), prove?.(key) ?? key.attest);
    const logged = await expectRefusal("/v1/enrollments", body, settings(appPolicy), 401);
    expect(logged).toEqual(
      stage === undefined ? [] : [{ event: "app_attest_attestation_rejected", stage }],
    );
  });

  function replaced(prove: Prove, change: Partial<Proof>): Prove {
    return async (message) => ({ ...(await prove(message)), ...change });
  }
  function filled(byte: number) {
    return ({ id }: Key) => raw("attestation", id, new Uint8Array(65_536).fill(byte));
  }
  function change(map: Map<string, unknown>, name: string, index?: number) {
    const value = statement(map).get(name);
    if (index === undefined) statement(map).set(name, flip(value, -1));
    else (value as unknown[])[index] = flip((value as unknown[])[index], -1);
  }
  function changeData(map: Map<string, unknown>, index: number) {
    map.set("authData", flip(map.get("authData"), index));
  }
  function nest(map: Map<string, unknown>, name: string, ...pattern: number[]) {
    const bytes = Uint8Array.from({ length: 60_000 }, (_, i) => pattern[i % pattern.length] ?? 0);
    if (name === "receipt") statement(map).set(name, bytes);
    else (statement(map).get(name) as unknown[])[0] = bytes;
  }

  it("whose intermediate is the root", async () => {
    const direct = await newAuthorities({ hasAttestationIntermediate: false });
    const { verifier } = direct;
    const app = createApp({ appAttestVerifier: verifier });
    const relay = createSwiftRelay({ appAttestRoots: verifier.roots, gateway });
    const { attest } = await newAppAttestKey({ authorities: direct });
    const body = await enrollment(await newDeviceKey(), attest);
    const refusals = [];
    for (const send of [
      (request, bindings) => app.fetch(request, bindings, createExecutionContext()),
      (request, bindings) => relay.fetch(request as never, bindings, createExecutionContext()),
    ] satisfies Send[]) {
      const { status, attestationRejections } = await post(send, "/v1/enrollments", body);
      refusals.push([status, ...attestationRejections]);
    }
    expect(refusals).toEqual([
      [401],
      [401, { event: "app_attest_attestation_rejected", stage: "certificate" }],
    ]);
  });

  it("under roots that only the request brings", async () => {
    const other = await newAppAttestKey({ authorities: await newAuthorities() });
    await expectRefusal(
      "/v1/enrollments",
      await enrollment(await newDeviceKey(), other.attest),
      {},
      401,
    );
  });

  it("for the key that the installation already has, which would reset its counter", async () => {
    const key = await newAppAttestKey();
    const { device, id } = await enroll("swift", key.attest);
    await expectRefusal("/v1/sessions", await renewal(device, id, key.attest), {}, 401);
  });

  it("for a key of another installation", async () => {
    const key = await newAppAttestKey();
    await enroll("swift", key.attest);
    const body = await enrollment(await newDeviceKey(), key.attest);
    await expectRefusal("/v1/enrollments", body, {}, 401);
  });
});

describe("The size limits of an attestation", () => {
  /** The length of ECDSA signatures varies, so try until the total fits. */
  async function ofSize(size: number) {
    const key = await newAppAttestKey();
    for (let padding = 60_000, tries = 0; tries < 200; tries++) {
      const device = await newDeviceKey();
      const body = await enrollment(device, async (message) => {
        const { object } = (
          await fixture({
            authorities,
            clientData: new TextEncoder().encode(message),
            keys: key.pair,
            receiptPadding: padding,
          })
        ).input;
        padding += size - object.length;
        return { kind: "attestation", key_id: key.id, data: toBase64Url(object) };
      });
      if (fromBase64Url(body.app_attest?.data ?? "")?.length === size) return body;
    }
    throw new Error("no attestation of this size");
  }

  it.each(versions)("lets %s accept 64 KiB", async (version) => {
    const body = await ofSize(65_536);
    expect(body.app_attest?.data).toHaveLength(87_382);
    expect((await post(relays[version], "/v1/enrollments", body)).status).toBe(201);
  });

  it("lets neither version accept one more byte", async () => {
    await expectRefusal("/v1/enrollments", await ofSize(65_537), {}, 422);
  });
});

describe("An assertion that both versions refuse", () => {
  type Key = Awaited<ReturnType<typeof newAppAttestKey>>;
  const signature = (map: Map<string, unknown>, bytes: number[]) =>
    map.set("signature", new Uint8Array(bytes));
  it.each<[string, string | undefined, (key: Key) => Prove, object?, number?]>([
    ["no counter above the last one", "counter", ({ assert }) => assert(5)],
    ["a counter of 0", "authenticator", ({ assert }) => assert(0)],
    [
      "another message",
      "signature_check",
      ({ assert }) =>
        () =>
          assert(6)("another message"),
    ],
    [
      "another policy app",
      undefined,
      ({ assert }) => assert(6),
      { appId: "OTHERTEAM1.com.example" },
    ],
    [
      "another policy environment",
      undefined,
      ({ assert }) => assert(6),
      { environment: "production" },
    ],
    [
      "a changed app hash",
      "authenticator",
      ({ assert }) =>
        edited(assert(6), (map) =>
          map.set("authenticatorData", flip(map.get("authenticatorData"), 0)),
        ),
    ],
    [
      "a changed counter",
      "signature_check",
      ({ assert }) =>
        edited(assert(6), (map) =>
          map.set("authenticatorData", flip(map.get("authenticatorData"), 36)),
        ),
    ],
    [
      "a changed signature",
      "signature_check",
      ({ assert }) =>
        edited(assert(6), (map) => map.set("signature", flip(map.get("signature"), -1))),
    ],
    [
      "r and s of 0",
      "signature_check",
      ({ assert }) => edited(assert(6), (map) => signature(map, [0x30, 6, 2, 1, 0, 2, 1, 0])),
    ],
    [
      "an empty signature",
      "signature_format",
      ({ assert }) => edited(assert(6), (map) => signature(map, [])),
    ],
    [
      "a negative r",
      "signature_format",
      ({ assert }) => edited(assert(6), (map) => signature(map, [0x30, 6, 2, 1, 0x80, 2, 1, 1])),
    ],
    [
      "a padded r",
      "signature_format",
      ({ assert }) => edited(assert(6), (map) => signature(map, [0x30, 7, 2, 2, 0, 1, 2, 1, 1])),
    ],
    [
      "an attestation's bytes",
      "decode",
      ({ id, attest }) =>
        async (message) => ({ ...(await attest(message)), kind: "assertion", key_id: id }),
    ],
    [
      "a trailing byte",
      "decode",
      ({ assert }) => altered(assert(6), (bytes) => new Uint8Array([...bytes, 0])),
    ],
    [
      "8 KiB of nested arrays",
      "decode",
      ({ id }) => raw("assertion", id, new Uint8Array(8192).fill(0x81)),
    ],
    ["more than 8 KiB", "decode", ({ id }) => raw("assertion", id, new Uint8Array(8193))],
    [
      "an unknown key",
      undefined,
      () => async (message) => (await newAppAttestKey()).assert(1)(message),
      {},
      428,
    ],
    [
      "an unknown key and unreadable data",
      undefined,
      () => async () => ({ kind: "assertion", key_id: "A".repeat(43), data: "=" }),
      {},
      401,
    ],
  ])("with %s", async (_, stage, prove, appPolicy, status = 401) => {
    const bindings = { ...settings(appPolicy), PUBLIC_ENROLLMENT_ENABLED: "true" };
    const key = await newAppAttestKey();
    const { device, id } = await enroll("swift", key.attest);
    const first = await renewal(device, id, key.assert(5));
    expect((await post(relays.swift, "/v1/sessions", first)).status).toBe(201);

    const body = await renewal(device, id, prove(key));
    await expectRefusal("/v1/sessions", body, bindings, status, stage);
    // Enrolling the same installation again takes the same decision.
    const again = await enrollment(device, prove(key));
    await expectRefusal("/v1/enrollments", again, bindings, status, stage);
  });

  it.each([
    [4096, 201],
    [4097, 401],
  ])("with authenticator data of %i bytes answers %i", async (size, status) => {
    for (const version of versions) {
      const key = await newAppAttestKey();
      const { device, id } = await enroll(version, key.attest);
      const dataOf = async (bundleVersion: string) => {
        const { assertion } = await fixture({ authorities, keys: key.pair, bundleVersion });
        return (decode(await assertion(1)).authenticatorData as Uint8Array).length;
      };
      const [long, base] = ["1".repeat(3000), await dataOf("1".repeat(3000))];
      const bundleVersion = long + "1".repeat(size - base);
      expect(await dataOf(bundleVersion)).toBe(size);
      const { assert } = await newAppAttestKey({ keys: key.pair, bundleVersion });
      const body = await renewal(device, id, assert(1));
      expect((await post(relays[version], "/v1/sessions", body)).status).toBe(status);
    }
  });
});

describe("The policy", () => {
  it.each<[string, object, Parameters<typeof fixture>[0] | undefined, object, number]>([
    ["required without a proof", { invite_code }, undefined, {}, 401],
    ["invite_only without a proof", { invite_code }, undefined, { mode: "invite_only" }, 201],
    ["invite_only with a proof", { invite_code }, {}, { mode: "invite_only" }, 201],
    ["invite_only with a proof and no code", {}, {}, { mode: "invite_only" }, 403],
    [
      "production with TestFlight",
      {},
      { environment: "production", category: 2 },
      { environment: "production" },
      201,
    ],
    [
      "production with the App Store",
      {},
      { environment: "production", category: 4 },
      { environment: "production" },
      201,
    ],
    [
      "production with an enterprise build",
      {},
      { environment: "production", category: 5 },
      { environment: "production" },
      401,
    ],
    [
      "production with a development build",
      {},
      { environment: "production", category: 3 },
      { environment: "production" },
      401,
    ],
  ])("%s", async (_, extra, options, appPolicy, status) => {
    const bindings = { ...settings(appPolicy), PUBLIC_ENROLLMENT_ENABLED: "true" };
    const outcomes = [];
    for (const version of versions) {
      const prove = options && (await newAppAttestKey(options)).attest;
      const body = { ...(await enrollment(await newDeviceKey(), prove)), ...extra };
      const result = await post(relays[version], "/v1/enrollments", body, bindings);
      const id = result.answer.installation_id as string | undefined;
      outcomes.push({ status: result.status, rows: id && (await rows(id)) });
      if (status !== 201) outcomes.push(result.answer);
    }
    expect(outcomes[0]).toMatchObject({ status });
    expectSame(outcomes.slice(outcomes.length / 2), outcomes.slice(0, outcomes.length / 2));
  });
});

/** ADR-0017 lists these. A change here means that the list is no longer true. */
describe("The versions differ here:", () => {
  const der = [
    "a signature in BER",
    // 30 <length> becomes 30 81 <length>, which DER forbids for short lengths.
    (map: Map<string, unknown>) => {
      const bytes = map.get("signature") as Uint8Array;
      map.set("signature", new Uint8Array([0x30, 0x81, ...bytes.slice(1)]));
    },
  ] as const;
  it(`only TypeScript accepts an assertion with ${der[0]}`, async () => {
    const statuses = [];
    for (const version of versions) {
      const key = await newAppAttestKey();
      const { device, id } = await enroll(version, key.attest);
      const body = await renewal(device, id, edited(key.assert(1), der[1]));
      const { status, rejections } = await post(relays[version], "/v1/sessions", body);
      statuses.push([status, ...rejections]);
    }
    expect(statuses).toEqual([
      [201],
      [401, { event: "app_attest_assertion_rejected", stage: "signature_format" }],
    ]);
  });

  it.each<[string, Parameters<typeof newAuthorities>[0], Parameters<typeof fixture>[0], number[]]>([
    [
      "only TypeScript accepts a receipt without an intermediate",
      { hasReceiptIntermediate: false },
      { isRootMissingInReceipt: true },
      [201, 401],
    ],
    // The copy of the root is then the only possible issuer of the signer.
    [
      "only TypeScript accepts a receipt whose intermediate is the root",
      { hasReceiptIntermediate: false },
      {},
      [201, 401],
    ],
    ["only Swift accepts a receipt with SHA-384", {}, { receiptHash: "SHA-384" }, [401, 201]],
  ])("%s", async (_, chain, options, expected) => {
    const direct = await newAuthorities(chain);
    const { verifier } = direct;
    const app = createApp({ appAttestVerifier: verifier });
    const relay = createSwiftRelay({ appAttestRoots: verifier.roots, gateway });
    const statuses = [];
    for (const send of [
      (request, bindings) => app.fetch(request, bindings, createExecutionContext()),
      (request, bindings) => relay.fetch(request as never, bindings, createExecutionContext()),
    ] satisfies Send[]) {
      const key = await newAppAttestKey({ authorities: direct, ...options });
      const body = await enrollment(await newDeviceKey(), key.attest);
      statuses.push((await post(send, "/v1/enrollments", body)).status);
    }
    expect(statuses).toEqual(expected);
  });

  it("only Swift accepts a receipt with a changed copy of the root, which it does not use", async () => {
    const { receipt: root } = authorities.verifier.roots;
    const statuses = [];
    for (const version of versions) {
      const { attest } = await newAppAttestKey();
      const prove = edited(attest, (map) => {
        const receipt = new Uint8Array(statement(map).get("receipt") as Uint8Array);
        const start = receipt.findIndex((_, at) =>
          root.every((byte, i) => receipt[at + i] === byte),
        );
        const name = root.findIndex((_, at) =>
          [..."Receipt Root"].every((letter, i) => root[at + i] === letter.charCodeAt(0)),
        );
        expect(Math.min(start, name)).toBeGreaterThan(0);
        receipt.set([0x58], start + name);
        statement(map).set("receipt", receipt);
      });
      const body = await enrollment(await newDeviceKey(), prove);
      statuses.push((await post(relays[version], "/v1/enrollments", body)).status);
    }
    expect(statuses).toEqual([401, 201]);
  });
});

it("gives the deployed program no way to trust other roots", async () => {
  const { roots } = authorities.verifier;
  const setting = JSON.stringify({
    attestation: toBase64Url(roots.attestation),
    receipt: toBase64Url(roots.receipt),
  });
  const { attest } = await newAppAttestKey();
  const body = await enrollment(await newDeviceKey(), attest);
  const bindings = { APP_ATTEST_ROOTS: setting };
  const send: Send = (request, bindings) =>
    deployed.fetch(request as never, bindings, createExecutionContext());

  expect((await post(send, "/v1/enrollments", body, bindings)).status).toBe(401);
  // The same request is valid where the test program reads this setting.
  expect((await post(relays.swift, "/v1/enrollments", body, bindings)).status).toBe(201);
});
