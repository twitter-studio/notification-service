/**
 * Use test IPs from the documentation range 2001:db8::/32. Assign a different /64 per request so
 * other tests cannot affect IPv6 rate limits, which Miniflare also enforces.
 */
export function clientAddress(): string {
  const [high = 0, low = 0] = crypto.getRandomValues(new Uint16Array(2));
  return `2001:db8:${high.toString(16)}:${low.toString(16)}::1`;
}

export function jsonHeaders(address = clientAddress()): Record<string, string> {
  return { "Content-Type": "application/json", "CF-Connecting-IP": address };
}
