import { env } from "cloudflare:workers";
import { loadDeviceTokenKeys } from "../../src/security/device-token";
import { toBase64Url } from "../../src/security/encoding";

/**
 * Events older than this are refused: the seven days for which accepted events are kept, minus the day
 * between cleanups and five minutes of clock skew (ADR-0009).
 */
export const MAX_EVENT_AGE_MS = (6 * 24 * 60 - 5) * 60 * 1000;

/** The key under which the relay records an event: an HMAC of the account and the sender's event ID. */
export async function eventKeyOf(accountId: string, eventId: string): Promise<string> {
  const { fingerprintKey } = await loadDeviceTokenKeys(env);
  const message = ["twitter-studio/event-key/v1", accountId, eventId].join("\n");
  const signed = await crypto.subtle.sign(
    "HMAC",
    fingerprintKey,
    new TextEncoder().encode(message),
  );
  return toBase64Url(new Uint8Array(signed));
}
