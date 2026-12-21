import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  CHALLENGE_TTL_MS,
  ChallengeKeyError,
  InvalidChallengeError,
  issueChallenge,
  loadChallengeKey,
  verifyChallenge,
} from "../../src/security/challenge";

const now = new Date("2026-11-04T00:00:00.000Z");

describe("Challenges", () => {
  it("verifies an unexpired challenge for its intended purpose and returns the nonce and expiry for recording its use", async () => {
    const key = await loadChallengeKey(env.CHALLENGE_SIGNING_KEY, env.DEVICE_TOKEN_KEY_CHECKS);
    const issued = await issueChallenge(key, "enroll", now);

    const verified = await verifyChallenge(key, issued.challenge, "enroll", now);

    expect(verified.nonce).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(verified.expiresAt).toEqual(new Date(now.getTime() + CHALLENGE_TTL_MS));
  });

  it("issues a different challenge each time", async () => {
    const key = await loadChallengeKey(env.CHALLENGE_SIGNING_KEY, env.DEVICE_TOKEN_KEY_CHECKS);

    expect((await issueChallenge(key, "enroll", now)).challenge).not.toBe(
      (await issueChallenge(key, "enroll", now)).challenge,
    );
  });

  it("rejects wrong-purpose, expired, and implausibly long-lived challenges", async () => {
    const key = await loadChallengeKey(env.CHALLENGE_SIGNING_KEY, env.DEVICE_TOKEN_KEY_CHECKS);
    const issued = await issueChallenge(key, "enroll", now);
    const future = await issueChallenge(key, "enroll", new Date(now.getTime() + 60 * 60 * 1000));

    await expect(verifyChallenge(key, issued.challenge, "session", now)).rejects.toThrow(
      InvalidChallengeError,
    );
    await expect(
      verifyChallenge(key, issued.challenge, "enroll", issued.expiresAt),
    ).rejects.toThrow(InvalidChallengeError);
    await expect(verifyChallenge(key, future.challenge, "enroll", now)).rejects.toThrow(
      InvalidChallengeError,
    );
  });

  it("rejects altered challenges, signatures by a different key, and malformed challenges", async () => {
    const key = await loadChallengeKey(env.CHALLENGE_SIGNING_KEY, env.DEVICE_TOKEN_KEY_CHECKS);
    const otherKey = await loadChallengeKey(
      "ICEiIyQlJicoKSorLC0uLzAxMjM0NTY3ODk6Ozw9Pj8=",
      env.DEVICE_TOKEN_KEY_CHECKS,
    );
    const { challenge } = await issueChallenge(key, "enroll", now);
    const [version, payload = "", mac = ""] = challenge.split(".");
    const flip = (text: string) =>
      `${text.slice(0, 5)}${text[5] === "A" ? "B" : "A"}${text.slice(6)}`;
    const forged = (await issueChallenge(otherKey, "enroll", now)).challenge;

    for (const broken of [
      `${version}.${flip(payload)}.${mac}`,
      `${version}.${payload}.${flip(mac)}`,
      `c2.${payload}.${mac}`,
      `${version}.${payload}`,
      `${version}.${payload}.${mac}.extra`,
      `${version}.${payload} .${mac}`,
      forged,
      "",
    ]) {
      await expect(verifyChallenge(key, broken, "enroll", now), broken).rejects.toThrow(
        InvalidChallengeError,
      );
    }
  });

  it("reports missing, malformed, or reused device token keys as signing key configuration errors", async () => {
    const deviceTokenKeys = JSON.parse(env.DEVICE_TOKEN_KEYS) as { keys: Record<string, string> };
    for (const encoded of [
      undefined,
      "",
      "c2hvcnQ=",
      "not base64!",
      env.DEVICE_TOKEN_FINGERPRINT_KEY,
      ...Object.values(deviceTokenKeys.keys),
    ]) {
      await expect(
        loadChallengeKey(encoded, env.DEVICE_TOKEN_KEY_CHECKS),
        String(encoded),
      ).rejects.toThrow(ChallengeKeyError);
    }
  });
});
