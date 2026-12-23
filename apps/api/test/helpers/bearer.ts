import type { BearerTokenHash } from "@notification-service/db";
import { toBase64Url } from "./encoding";

// Session and relay credentials are high-entropy bearer tokens. Store only their hashes and return
// plaintext once at issuance (ADR-0006). With 32 random bytes, unkeyed SHA-256 suffices to resist
// guessing. Prefix each token by purpose to help secret scanning.

/**
 * Session and relay tokens are bearer credentials. Verification codes travel by push to prove
 * ownership of the device token.
 */
export type BearerKind = "session" | "relay" | "verification";

const PREFIX: Record<BearerKind, string> = { session: "tss_", relay: "tsr_", verification: "tsv_" };

export function newBearerToken(kind: BearerKind): string {
  return `${PREFIX[kind]}${toBase64Url(crypto.getRandomValues(new Uint8Array(32)))}`;
}

/** Token hash (SHA-256, 43 Base64URL characters). Store only this value. */
export async function hashBearerToken(token: string): Promise<BearerTokenHash> {
  return toBase64Url(
    new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token))),
  ) as BearerTokenHash;
}

/** Hash both strings before comparing them to avoid revealing their contents through timing. */
export async function constantTimeEquals(a: string, b: string): Promise<boolean> {
  const [left, right] = await Promise.all(
    [a, b].map(
      async (value) =>
        new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))),
    ),
  );
  if (left === undefined || right === undefined) return false;
  return crypto.subtle.timingSafeEqual(left, right);
}
