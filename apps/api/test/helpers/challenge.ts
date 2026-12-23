import { z } from "zod";
import { deviceTokenKeyCheckValues, keyCheckValue } from "../../src/security/device-token";
import { decodeKey32, fromBase64Url, toBase64Url } from "../../src/security/encoding";

// Tests issue and read challenges with this, as the relay does in Swift (Sources/RelayCore/Challenge.swift).
// The device key signs these challenges during enrollment and session renewal (ADR-0006). Sign
// each challenge with a server secret without writing to D1 so anonymous callers cannot consume
// writes. Record the challenge on first use and reject reuse.

const VERSION = "c1";
export const CHALLENGE_TTL_MS = 5 * 60 * 1000;
/**
 * Allow for clock skew between servers. Reject challenges expiring too far in the future to have
 * been issued. Keep used challenges for this interval past expiry because a slower server may
 * still accept them.
 */
export const CLOCK_SKEW_MS = 60 * 1000;

export type ChallengePurpose =
  "enroll" | "session" | "relay_credential" | "device" | "delete_account";

/** Malformed, expired, or wrong-purpose challenge (401). */
export class InvalidChallengeError extends Error {
  override name = "InvalidChallengeError";
}

/** Invalid challenge signing key configuration (500). */
export class ChallengeKeyError extends Error {
  override name = "ChallengeKeyError";
}

const PayloadSchema = z.object({
  v: z.literal(1),
  n: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  p: z.enum(["enroll", "session", "relay_credential", "device", "delete_account"]),
  e: z.number().int(),
});

/**
 * Read the challenge signing key from `CHALLENGE_SIGNING_KEY` (32 bytes in Base64). Reject keys
 * matching any device token key in `DEVICE_TOKEN_KEY_CHECKS` to limit the impact of a compromise
 * to one purpose.
 */
export async function loadChallengeKey(
  encoded: string | undefined,
  deviceTokenKeyChecks: string,
): Promise<CryptoKey> {
  const bytes = decodeKey32(encoded);
  if (bytes === undefined)
    throw new ChallengeKeyError("CHALLENGE_SIGNING_KEY must be 32 bytes of Base64");
  if (deviceTokenKeyCheckValues(deviceTokenKeyChecks).has(await keyCheckValue(bytes)))
    throw new ChallengeKeyError("CHALLENGE_SIGNING_KEY must differ from the device token keys");
  return crypto.subtle.importKey("raw", bytes, { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
    "verify",
  ]);
}

/** Read the challenge signing key from the `CHALLENGE_SIGNING_KEY` environment secret. */
export function challengeKeyFromEnv(env: Env): Promise<CryptoKey> {
  return loadChallengeKey(env.CHALLENGE_SIGNING_KEY, env.DEVICE_TOKEN_KEY_CHECKS);
}

/** Issue a purpose-specific challenge in the form `c1.<payload>.<HMAC>`. */
export async function issueChallenge(
  key: CryptoKey,
  purpose: ChallengePurpose,
  now = new Date(),
): Promise<{ challenge: string; expiresAt: Date }> {
  const expiresAt = new Date(now.getTime() + CHALLENGE_TTL_MS);
  const nonce = toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
  const payload = toBase64Url(
    new TextEncoder().encode(
      JSON.stringify({ v: 1, n: nonce, p: purpose, e: expiresAt.getTime() }),
    ),
  );
  const signed = `${VERSION}.${payload}`;
  const mac = new Uint8Array(
    await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(signed)),
  );
  return { challenge: `${signed}.${toBase64Url(mac)}`, expiresAt };
}

/**
 * Verify the challenge and return the nonce and expiry to record its use. Throw on malformed,
 * expired, or wrong-purpose challenges.
 */
export async function verifyChallenge(
  key: CryptoKey,
  challenge: string,
  purpose: ChallengePurpose,
  now = new Date(),
): Promise<{ nonce: string; expiresAt: Date }> {
  const parts = challenge.split(".");
  const [version, payloadText, macText] = parts;
  if (
    parts.length !== 3 ||
    version !== VERSION ||
    payloadText === undefined ||
    macText === undefined
  ) {
    throw new InvalidChallengeError("invalid challenge");
  }
  const mac = fromBase64Url(macText);
  const payloadBytes = fromBase64Url(payloadText);
  if (mac === undefined || payloadBytes === undefined)
    throw new InvalidChallengeError("invalid challenge");
  // Use crypto.subtle.verify for HMAC comparison to avoid leaking the expected value through
  // timing.
  const valid = await crypto.subtle.verify(
    "HMAC",
    key,
    mac,
    new TextEncoder().encode(`${VERSION}.${payloadText}`),
  );
  if (!valid) throw new InvalidChallengeError("invalid challenge");

  let payload: z.infer<typeof PayloadSchema>;
  try {
    payload = PayloadSchema.parse(
      JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(payloadBytes)),
    );
  } catch {
    throw new InvalidChallengeError("invalid challenge");
  }
  if (payload.p !== purpose) throw new InvalidChallengeError("challenge purpose does not match");
  if (payload.e <= now.getTime()) throw new InvalidChallengeError("challenge expired");
  if (payload.e > now.getTime() + CHALLENGE_TTL_MS + CLOCK_SKEW_MS)
    throw new InvalidChallengeError("invalid challenge");
  return { nonce: payload.n, expiresAt: new Date(payload.e) };
}
