import { ProblemError } from "../problem";

// Enrollment and session limits use Workers Rate Limiting bindings (ADR-0006). Counts are
// approximate per Cloudflare location and may overshoot slightly. Use them to slow guessing and D1
// write exhaustion. Avoid relying on them for exact quotas such as billing.

/**
 * Count the attempt and return true within the limit. Use this to skip part of an operation
 * without returning 429.
 */
export async function isWithinRateLimit(limiter: RateLimit, key: string): Promise<boolean> {
  return (await limiter.limit({ key })).success;
}

/**
 * Hash sensitive identifiers such as token fingerprints into short keys so the rate limiter never
 * receives the original value.
 */
export async function rateLimitKeyOf(value: string): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)),
  );
  return Array.from(digest.slice(0, 16), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Throw 429 over the limit. The `key` combines the scope (IP or installation) and purpose. */
export async function enforceRateLimit(limiter: RateLimit, key: string): Promise<void> {
  if (!(await isWithinRateLimit(limiter, key))) {
    // The period in wrangler.jsonc is 60 seconds.
    throw new ProblemError(429, "Too Many Requests", undefined, { "Retry-After": "60" });
  }
}

/**
 * Cross-zone Workers share a fixed IP, so group by the owning zone supplied by Cloudflare
 * (ADR-0006).
 */
export function authenticationSourceKey(request: Request): string {
  const ip = request.headers.get("CF-Connecting-IP") ?? "";
  const groups = parseIpv6(ip);
  const isCrossZone =
    groups?.map((part) => part.toString(16)).join(":") === "2a06:98c0:3600:0:0:0:0:103";
  if (!isCrossZone) return clientAddressKey(request);
  const zone = request.headers.get("CF-Worker")?.toLowerCase();
  if (zone === undefined || zone.length > 253 || !/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(zone)) {
    return "worker:unknown";
  }
  return `worker:${zone}`;
}

/**
 * Use Cloudflare's source IP for anonymous requests (challenge, enrollment, session renewal). Rate
 * Limiting guidance discourages shared IPs, but these routes have no other identifier. Group IPv6
 * by /64 because ISPs and VPS providers allocate at least that much to one user. Count IPv4-mapped
 * (::ffff:0:0/96) and NAT64 (64:ff9b::/96) addresses as IPv4 regardless of notation. Do not group
 * addresses starting with 64 zero bits (IPv4-compatible, loopback, etc.) because unrelated IPv4
 * users would share a bucket. Use the raw value for missing or unparseable inputs, including local
 * runs and tests.
 */
export function clientAddressKey(request: Request): string {
  const header = request.headers.get("CF-Connecting-IP") ?? "unknown";
  const groups = header.includes(":") ? parseIpv6(header) : undefined;
  if (groups === undefined) return `ip:${header}`;
  const zero = (from: number, to: number) => groups.slice(from, to).every((group) => group === 0);
  const ipv4Mapped = zero(0, 5) && groups[5] === 0xffff;
  const nat64 = groups[0] === 0x64 && groups[1] === 0xff9b && zero(2, 6);
  if (ipv4Mapped || nat64) {
    const [high = 0, low = 0] = groups.slice(6);
    return `ip:${[high >> 8, high & 0xff, low >> 8, low & 0xff].join(".")}`;
  }
  const hex = groups.map((group) => group.toString(16));
  if (zero(0, 4)) return `ip6:${hex.join(":")}`;
  return `ip6:${hex.slice(0, 4).join(":")}::/64`;
}

/**
 * Parse IPv6 into eight 16-bit groups, including `::` compression and dotted IPv4 tails. Return
 * undefined on failure.
 */
export function parseIpv6(address: string): number[] | undefined {
  const halves = address.split("::");
  if (halves.length > 2) return undefined;
  const parts = halves.map((half) => (half === "" ? [] : half.split(":")));
  const [head = [], tail] = parts;
  const lastPart = (tail ?? head).at(-1);
  // Convert a dotted IPv4 tail (192.0.2.1) into two 16-bit groups.
  const ipv4 = lastPart?.includes(".") ? parseIpv4(lastPart) : undefined;
  if (lastPart?.includes(".") && ipv4 === undefined) return undefined;
  const toGroups = (texts: string[]) =>
    texts.map((text) => (/^[0-9a-fA-F]{1,4}$/.test(text) ? Number.parseInt(text, 16) : Number.NaN));
  const withIpv4 = (texts: string[], isLast: boolean) => {
    if (!isLast || ipv4 === undefined) return toGroups(texts);
    return [...toGroups(texts.slice(0, -1)), (ipv4[0] << 8) | ipv4[1], (ipv4[2] << 8) | ipv4[3]];
  };
  const headGroups = withIpv4(head, tail === undefined);
  const tailGroups = tail === undefined ? [] : withIpv4(tail, true);
  const missing = 8 - headGroups.length - tailGroups.length;
  if (tail === undefined ? missing !== 0 : missing < 1) return undefined;
  const groups = [...headGroups, ...Array<number>(missing).fill(0), ...tailGroups];
  return groups.every((group) => Number.isInteger(group)) ? groups : undefined;
}

function parseIpv4(text: string): [number, number, number, number] | undefined {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(text);
  if (match === null) return undefined;
  const octets = match.slice(1).map(Number);
  if (!octets.every((octet) => octet <= 255)) return undefined;
  const [a = 0, b = 0, c = 0, d = 0] = octets;
  return [a, b, c, d];
}
