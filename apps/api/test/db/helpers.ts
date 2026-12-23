/**
 * Use unique values per test because the D1 database retains IDs, hashes, and tokens between
 * tests.
 */
export function unique(prefix: string): string {
  return `${prefix}-${crypto.randomUUID()}`;
}

/** Unique per-test token hash satisfying the database CHECK (43 Base64URL characters). */
export function testHash(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

export const TOPIC = "com.twitter-studio.Tweetbox";
