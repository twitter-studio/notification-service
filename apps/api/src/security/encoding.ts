/** Base64URL without `=` padding. */
export function toBase64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

/**
 * Return undefined unless the input matches `toBase64Url` (no `=` padding and zero unused bits in
 * the last character). Public keys are compared as strings, so enforce one encoding per byte
 * sequence to prevent duplicate enrollment. Decode and re-encode because atob ignores whitespace
 * and unused bits.
 */
export function fromBase64Url(encoded: string): Uint8Array<ArrayBuffer> | undefined {
  if (!/^[A-Za-z0-9_-]*$/.test(encoded)) return undefined;
  let bytes: Uint8Array<ArrayBuffer>;
  try {
    bytes = Uint8Array.from(atob(encoded.replaceAll("-", "+").replaceAll("_", "/")), (char) =>
      char.charCodeAt(0),
    );
  } catch {
    return undefined;
  }
  return toBase64Url(bytes) === encoded ? bytes : undefined;
}

/** Decode a Base64-encoded 32-byte secret key. Return undefined on invalid input. */
export function decodeKey32(encoded: string | undefined): Uint8Array<ArrayBuffer> | undefined {
  if (encoded === undefined || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) return undefined;
  try {
    const bytes = Uint8Array.from(atob(encoded), (char) => char.charCodeAt(0));
    return bytes.length === 32 ? bytes : undefined;
  } catch {
    return undefined;
  }
}
