import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fromBase64Url, toBase64Url } from "../src/security/encoding";
import { enrollNewDevice, INVITE } from "../test/helpers/api";
import {
  CHALLENGE_TTL_MS,
  type ChallengePurpose,
  CLOCK_SKEW_MS,
  challengeKeyFromEnv,
  issueChallenge,
  loadChallengeKey,
} from "../test/helpers/challenge";
import { newDeviceKey } from "../test/helpers/device-key";
import {
  enrollmentMessage,
  relayCredentialMessage,
  sessionMessage,
} from "../test/helpers/installation-key";
import {
  bearer,
  type Owner,
  resetObserved,
  send,
  type Version,
  versions,
} from "./support/versions";

type Response = Awaited<ReturnType<typeof send>>;
const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
// `send` leaves this limiter to Miniflare, which would count every enrollment of this file together.
const allow = { CLIENT_RATE_LIMITER: { limit: async () => ({ success: true }) } };

const count = async (sql: string, ...values: unknown[]) =>
  (
    await env.DB.prepare(sql)
      .bind(...values)
      .first<{ n: number }>()
  )?.n;
const usedChallenges = () => count("SELECT count(*) AS n FROM used_challenges");
const usedAt = async (challenge: string) =>
  (
    await env.DB.prepare("SELECT expires_at FROM used_challenges WHERE nonce = ?1")
      .bind(payloadOf(challenge).n)
      .first<{ expires_at: number }>()
  )?.expires_at;
const installationsOf = (...publicKeys: string[]) =>
  count(
    `SELECT count(*) AS n FROM installations WHERE public_key IN (${publicKeys.map(() => "?").join()})`,
    ...publicKeys,
  );
const credentialsOf = async (owner: Owner) =>
  (
    await env.DB.prepare(
      "SELECT id, secret_hash, revoked_at FROM relay_credentials WHERE account_id = ?1 ORDER BY id",
    )
      .bind(owner.enrolled.account_id)
      .all()
  ).results;

const payloadOf = (challenge: string) =>
  JSON.parse(
    new TextDecoder().decode(fromBase64Url(challenge.split(".")[1] ?? "") ?? new Uint8Array()),
  ) as { n: string; e: number };
const mint = async (purpose: ChallengePurpose, issuedAt = new Date()) =>
  (await issueChallenge(await challengeKeyFromEnv(env), purpose, issuedAt)).challenge;
const detail = (response: Response) => (JSON.parse(response.text) as { detail?: string }).detail;

type EnrollmentBody = { challenge: string; public_key: string; signature: string };
/**
 * Enrolls a new device key, which signs the challenge as given. `change` alters the body after
 * signing, and `publicKey` is the text of the key that is sent and signed.
 */
async function enroll(
  version: Version,
  challenge: string,
  options: {
    change?: (body: EnrollmentBody) => Partial<EnrollmentBody>;
    publicKey?: (valid: string) => string;
    device?: Awaited<ReturnType<typeof newDeviceKey>>;
  } = {},
) {
  const device = options.device ?? (await newDeviceKey());
  const publicKey = options.publicKey?.(device.publicKey) ?? device.publicKey;
  const body = {
    challenge,
    public_key: publicKey,
    signature: await device.sign(enrollmentMessage(challenge, publicKey)),
    invite_code: INVITE,
  };
  const response = await send(version, "POST", "/v1/enrollments", {
    body: { ...body, ...options.change?.(body) },
    bindings: allow,
  });
  return { response, device, written: () => installationsOf(device.publicKey, publicKey) };
}

/** Rotates the relay credential. `change` alters the signature after signing. */
async function rotate(
  version: Version,
  owner: Owner,
  challenge: string,
  change: (signature: string) => string = (signature) => signature,
) {
  const message = relayCredentialMessage(challenge, owner.enrolled.installation_id);
  const body = { challenge, signature: change(await owner.device.sign(message)) };
  return send(version, "POST", "/v1/relay-credentials/rotate", { headers: bearer(owner), body });
}

/** Well-formed challenges that the signing key did not sign, and malformed ones. */
async function refused(purpose: ChallengePurpose): Promise<[string, string][]> {
  const challenge = await mint(purpose);
  const [version, payload = "", mac = ""] = challenge.split(".");
  const flip = (text: string) =>
    `${text.slice(0, 5)}${text[5] === "A" ? "B" : "A"}${text.slice(6)}`;
  const otherKey = await loadChallengeKey(
    btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))),
    env.DEVICE_TOKEN_KEY_CHECKS,
  );
  return [
    ["a changed payload", `${version}.${flip(payload)}.${mac}`],
    ["a changed MAC", `${version}.${payload}.${flip(mac)}`],
    ["another version", `c2.${payload}.${mac}`],
    ["two parts", `${version}.${payload}`],
    ["four parts", `${version}.${payload}.${mac}.extra`],
    ["a space in the payload", `${version}.${payload} .${mac}`],
    ["another signing key", (await issueChallenge(otherKey, purpose)).challenge],
    ["nothing", ""],
  ];
}

/** The same bytes with the unused bits of the last character set, which `atob` ignores. */
const withUnusedBits = (text: string) =>
  `${text.slice(0, -1)}${ALPHABET[ALPHABET.indexOf(text.at(-1) ?? "") + 1]}`;
/** Encodings of the same bytes that are not what `toBase64Url` returns. */
const noncanonical: [string, RegExp, (text: string) => string][] = [
  ["a plus", /-/, (text) => text.replaceAll("-", "+")],
  ["a slash", /_/, (text) => text.replaceAll("_", "/")],
  ["a space", /^/, (text) => `${text.slice(0, 10)} ${text.slice(10)}`],
  ["padding", /^/, (text) => `${text}${"=".repeat((4 - (text.length % 4)) % 4)}`],
  ["unused bits that are not zero", /^/, withUnusedBits],
];
/** Repeats until the value contains what the case replaces. */
async function containing<T>(pattern: RegExp, make: () => Promise<T>, text: (value: T) => string) {
  for (;;) {
    const value = await make();
    if (pattern.test(text(value))) return value;
  }
}

beforeEach(() => {
  resetObserved();
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
});

describe.each(versions)("Challenges on signed requests in %s", (version) => {
  it("refuses an enrollment whose challenge the signing key did not sign", async () => {
    for (const [name, challenge] of await refused("enroll")) {
      const before = await usedChallenges();

      const { response, written } = await enroll(version, challenge);

      expect(response.status, name).toBe(401);
      expect(detail(response), name).toBe("The challenge is invalid.");
      expect(await written(), name).toBe(0);
      expect(await usedChallenges(), name).toBe(before);
    }
  });

  it("refuses a rotation whose challenge the signing key did not sign", async () => {
    const owner = await enrollNewDevice();
    const credentials = await credentialsOf(owner);
    const before = await usedChallenges();

    for (const [name, challenge] of await refused("relay_credential")) {
      const response = await rotate(version, owner, challenge);

      expect(response.status, name).toBe(401);
      expect(detail(response), name).toBe("The challenge is invalid.");
    }
    expect(await credentialsOf(owner)).toEqual(credentials);
    expect(await usedChallenges()).toBe(before);
  });

  it("accepts a challenge from one millisecond before its expiry to the allowed clock skew", async () => {
    const owner = await enrollNewDevice();
    const now = Date.now();
    // Both versions read the clock on each request, so one fixed time gives exact bounds.
    vi.useFakeTimers({ toFake: ["Date"], now });
    const issuedAt = {
      expired: new Date(now - CHALLENGE_TTL_MS),
      lastMillisecond: new Date(now - CHALLENGE_TTL_MS + 1),
      latestClock: new Date(now + CLOCK_SKEW_MS),
      tooLate: new Date(now + CLOCK_SKEW_MS + 1),
    };
    expect(payloadOf(await mint("enroll", issuedAt.expired)).e).toBe(now);
    expect(payloadOf(await mint("enroll", issuedAt.tooLate)).e).toBe(
      now + CHALLENGE_TTL_MS + CLOCK_SKEW_MS + 1,
    );

    for (const time of [issuedAt.expired, issuedAt.tooLate]) {
      const before = await usedChallenges();
      const enrollment = await enroll(version, await mint("enroll", time));
      expect(enrollment.response.status).toBe(401);
      expect(detail(enrollment.response)).toBe("The challenge is invalid.");
      expect(await enrollment.written()).toBe(0);
      const rotation = await rotate(version, owner, await mint("relay_credential", time));
      expect(rotation.status).toBe(401);
      expect(await usedChallenges()).toBe(before);
    }
    for (const time of [issuedAt.lastMillisecond, issuedAt.latestClock]) {
      const enrollment = await enroll(version, await mint("enroll", time));
      expect(enrollment.response.status).toBe(201);
      expect(await enrollment.written()).toBe(1);
      const rotation = await rotate(version, owner, await mint("relay_credential", time));
      expect(rotation.status).toBe(201);
    }
  });

  it("records the nonce of a used challenge until the challenge expires", async () => {
    const challenges = {
      enroll: await mint("enroll", new Date(Date.now() - 1000)),
      session: await mint("session", new Date(Date.now() - 2000)),
      rotate: await mint("relay_credential", new Date(Date.now() - 3000)),
    };
    for (const challenge of Object.values(challenges))
      expect(await usedAt(challenge)).toBeUndefined();

    const { response, device } = await enroll(version, challenges.enroll);
    expect(response.status).toBe(201);
    const enrolled = JSON.parse(response.text) as Owner["enrolled"];
    const renewal = await send(version, "POST", "/v1/sessions", {
      body: {
        installation_id: enrolled.installation_id,
        challenge: challenges.session,
        signature: await device.sign(sessionMessage(challenges.session, enrolled.installation_id)),
      },
      bindings: allow,
    });
    expect(renewal.status).toBe(201);
    expect((await rotate(version, { device, enrolled }, challenges.rotate)).status).toBe(201);

    for (const challenge of Object.values(challenges)) {
      expect(payloadOf(challenge).n).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(await usedAt(challenge)).toBe(payloadOf(challenge).e);
    }
    // Another key cannot use the challenge again.
    const again = await enroll(version, challenges.enroll);
    expect(again.response.status).toBe(409);
    expect(await again.written()).toBe(0);
  });
});

describe.each(versions)("Base64URL on signed requests in %s", (version) => {
  it.each(noncanonical)("refuses a public key with %s", async (_, pattern, change) => {
    const device = await containing(pattern, newDeviceKey, (key) => key.publicKey);
    const challenge = await mint("enroll");
    const before = await usedChallenges();
    expect(fromBase64Url(device.publicKey)).toHaveLength(65);
    const changed = change(device.publicKey);
    expect(changed).not.toBe(device.publicKey);
    expect(atob(changed.replaceAll("-", "+").replaceAll("_", "/"))).toBe(
      String.fromCharCode(...(fromBase64Url(device.publicKey) ?? [])),
    );

    // The device signs the key as it is sent, so only the encoding is wrong.
    const { response, written } = await enroll(version, challenge, {
      device,
      publicKey: () => changed,
    });

    expect(response.status).toBe(422);
    expect(detail(response)).toBe("The public key is invalid.");
    expect(await written()).toBe(0);
    expect(await usedChallenges()).toBe(before);
    expect((await enroll(version, challenge, { device })).response.status).toBe(201);
  });

  it.each(noncanonical)("refuses an enrollment signature with %s", async (_, pattern, change) => {
    const challenge = await mint("enroll");
    const before = await usedChallenges();
    const device = await newDeviceKey();
    const signature = await containing(
      pattern,
      () => device.sign(enrollmentMessage(challenge, device.publicKey)),
      (signature) => signature,
    );
    expect(fromBase64Url(signature)).toHaveLength(64);

    const { response, written } = await enroll(version, challenge, {
      device,
      change: () => ({ signature: change(signature) }),
    });

    expect(response.status).toBe(401);
    expect(detail(response)).toBe("The signature is invalid.");
    expect(await written()).toBe(0);
    expect(await usedChallenges()).toBe(before);
    const valid = await enroll(version, challenge, { device, change: () => ({ signature }) });
    expect(valid.response.status).toBe(201);
  });

  it("refuses a rotation signature that is not canonical", async () => {
    const owner = await enrollNewDevice();
    const credentials = await credentialsOf(owner);
    const before = await usedChallenges();

    for (const [name, pattern, change] of noncanonical) {
      const challenge = await mint("relay_credential");
      let sent = "";
      // A signature without the character to replace would be sent unchanged.
      while (!pattern.test(sent))
        sent = await owner.device.sign(
          relayCredentialMessage(challenge, owner.enrolled.installation_id),
        );
      const response = await rotate(version, owner, challenge, () => change(sent));

      expect(response.status, name).toBe(401);
      expect(detail(response), name).toBe("The signature is invalid.");
    }
    expect(await credentialsOf(owner)).toEqual(credentials);
    expect(await usedChallenges()).toBe(before);
  });

  it("encodes the unused bits of a key and of a signature as zero", () => {
    // 65 bytes leave two unused bits in the last character, and 64 bytes leave four.
    for (const length of [65, 64]) {
      const text = toBase64Url(crypto.getRandomValues(new Uint8Array(length)));
      expect(fromBase64Url(text)).toHaveLength(length);
      expect(fromBase64Url(withUnusedBits(text))).toBeUndefined();
    }
  });
});
