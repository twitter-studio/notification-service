import type { DeviceTokenCiphertext, DeviceTokenFingerprint } from "@notification-service/db";
import { z } from "zod";

type ApnsEnvironment = "sandbox" | "production";

// Tests seal and open stored tokens with this, as the relay does in Swift (Sources/RelayCore/DeviceToken.swift).
// Encrypt APNs device tokens for storage and fingerprint them to enforce uniqueness (ADR-0005).

const CIPHERTEXT_VERSION = "v1";
const FINGERPRINT_VERSION = "f1";
const KEY_ID = /^[A-Za-z0-9_-]{1,32}$/;
const BASE64URL = /^[A-Za-z0-9_-]+$/;
const KEY_BYTES = 32;
const IV_BYTES = 12;
const GCM_TAG_BYTES = 16;
const KEY_CHECK_CONTEXT = new TextEncoder().encode("twitter-studio/key-check/v1");

/** Invalid device token format in the request (422). */
export class InvalidDeviceTokenError extends Error {
  override name = "InvalidDeviceTokenError";
}

/** Invalid key configuration, such as a mistyped secret or setting (500). */
export class DeviceTokenKeyError extends Error {
  override name = "DeviceTokenKeyError";
}

/**
 * Unreadable database ciphertext due to tampering, a missing key, a mismatched row, or a similar
 * error (500).
 */
export class DeviceTokenCiphertextError extends Error {
  override name = "DeviceTokenCiphertextError";
}

/**
 * Bind ciphertext to its device row (ADR-0005). Each row holds one token, and copying ciphertext
 * to another row prevents decryption.
 */
export type DeviceTokenBinding = {
  installationId: string;
  apnsEnvironment: ApnsEnvironment;
  topic: string;
};

export type DeviceTokenKeys = {
  currentKeyId: string;
  /** Keys by ID. Only the current key can encrypt. The rest can only decrypt. */
  keys: ReadonlyMap<string, CryptoKey>;
  fingerprintKey: CryptoKey;
};

export type DeviceTokenKeyEnv = {
  DEVICE_TOKEN_KEYS: string;
  DEVICE_TOKEN_FINGERPRINT_KEY: string;
  DEVICE_TOKEN_KEY_CHECKS: string;
};

const KeyringSchema = z.object({
  current: z.string().regex(KEY_ID),
  keys: z.record(z.string().regex(KEY_ID), z.string()),
});

const KeyChecksSchema = z.object({
  fingerprint: z.string(),
  keys: z.record(z.string().regex(KEY_ID), z.string()),
});

/**
 * Key check value (16 hexadecimal characters). Store in the nonsecret `DEVICE_TOKEN_KEY_CHECKS`
 * setting to detect mistyped keys.
 */
export async function keyCheckValue(key: Uint8Array<ArrayBuffer>): Promise<string> {
  const data = new Uint8Array(KEY_CHECK_CONTEXT.length + key.length);
  data.set(KEY_CHECK_CONTEXT);
  data.set(key, KEY_CHECK_CONTEXT.length);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", data));
  return Array.from(digest.slice(0, 8), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Return all check values in `DEVICE_TOKEN_KEY_CHECKS` to detect key reuse across purposes. */
export function deviceTokenKeyCheckValues(json: string): ReadonlySet<string> {
  const checks = parseJson(KeyChecksSchema, json, "DEVICE_TOKEN_KEY_CHECKS");
  return new Set([checks.fingerprint, ...Object.values(checks.keys)]);
}

/**
 * Load keys from `DEVICE_TOKEN_KEYS` and `DEVICE_TOKEN_FINGERPRINT_KEY`. Check each against
 * `DEVICE_TOKEN_KEY_CHECKS` and throw on mismatch. Otherwise a mistyped old key might go unnoticed
 * until decryption fails. Never include key material in errors.
 */
export async function loadDeviceTokenKeys(env: DeviceTokenKeyEnv): Promise<DeviceTokenKeys> {
  const keyring = parseJson(KeyringSchema, env.DEVICE_TOKEN_KEYS, "DEVICE_TOKEN_KEYS");
  const checks = parseJson(KeyChecksSchema, env.DEVICE_TOKEN_KEY_CHECKS, "DEVICE_TOKEN_KEY_CHECKS");
  // Indexing keyring.keys[current] could accept an inherited property such as "constructor".
  if (!Object.hasOwn(keyring.keys, keyring.current)) {
    throw new DeviceTokenKeyError("DEVICE_TOKEN_KEYS: current key is missing");
  }

  const encryptionKeyChecks = new Set<string>();
  const keys = new Map<string, CryptoKey>();
  for (const [id, encoded] of Object.entries(keyring.keys)) {
    const bytes = decodeKey(encoded, `DEVICE_TOKEN_KEYS.${id}`);
    const check = await keyCheckValue(bytes);
    if (checks.keys[id] !== check)
      throw new DeviceTokenKeyError(`DEVICE_TOKEN_KEYS.${id} does not match its key check`);
    encryptionKeyChecks.add(check);
    // Older keys can only decrypt so new ciphertext always uses the current key after rotation.
    const usages: ("encrypt" | "decrypt")[] =
      id === keyring.current ? ["encrypt", "decrypt"] : ["decrypt"];
    keys.set(id, await crypto.subtle.importKey("raw", bytes, "AES-GCM", false, usages));
  }

  const fingerprintBytes = decodeKey(
    env.DEVICE_TOKEN_FINGERPRINT_KEY,
    "DEVICE_TOKEN_FINGERPRINT_KEY",
  );
  const fingerprintCheck = await keyCheckValue(fingerprintBytes);
  if (checks.fingerprint !== fingerprintCheck) {
    throw new DeviceTokenKeyError("DEVICE_TOKEN_FINGERPRINT_KEY does not match its key check");
  }
  if (encryptionKeyChecks.has(fingerprintCheck)) {
    throw new DeviceTokenKeyError(
      "DEVICE_TOKEN_FINGERPRINT_KEY must differ from the encryption keys",
    );
  }
  const fingerprintKey = await crypto.subtle.importKey(
    "raw",
    fingerprintBytes,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return { currentKeyId: keyring.current, keys, fingerprintKey };
}

/**
 * Normalize a hexadecimal APNs device token to lowercase, validate it, and throw on invalid input.
 */
export function normalizeDeviceToken(token: string): string {
  // Apple does not guarantee a fixed token length (currently 32 bytes). Check a range and reject
  // trailing newlines and other invalid characters.
  if (!/^(?:[0-9a-fA-F]{2}){16,128}$/.test(token))
    throw new InvalidDeviceTokenError("invalid device token");
  return token.toLowerCase();
}

/**
 * Token fingerprint (`f1.<HMAC-SHA256>`) for database uniqueness. The key prevents offline
 * guessing from the fingerprint.
 */
export async function fingerprintDeviceToken(
  keys: DeviceTokenKeys,
  token: string,
): Promise<DeviceTokenFingerprint> {
  const signature = await crypto.subtle.sign(
    "HMAC",
    keys.fingerprintKey,
    new TextEncoder().encode(normalizeDeviceToken(token)),
  );
  return `${FINGERPRINT_VERSION}.${toBase64Url(new Uint8Array(signature))}` as DeviceTokenFingerprint;
}

/**
 * Encrypt a token bound to its device row and return its fingerprint as well. A fresh IV produces
 * different ciphertext even for the same token.
 */
export async function sealDeviceToken(
  keys: DeviceTokenKeys,
  token: string,
  binding: DeviceTokenBinding,
): Promise<{ ciphertext: DeviceTokenCiphertext; fingerprint: DeviceTokenFingerprint }> {
  const normalized = normalizeDeviceToken(token);
  const key = keys.keys.get(keys.currentKeyId);
  if (key === undefined) throw new DeviceTokenKeyError("current key is missing");
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: additionalData(keys.currentKeyId, binding) },
    key,
    new TextEncoder().encode(normalized),
  );
  return {
    ciphertext: [
      CIPHERTEXT_VERSION,
      keys.currentKeyId,
      toBase64Url(iv),
      toBase64Url(new Uint8Array(ciphertext)),
    ].join(".") as DeviceTokenCiphertext,
    fingerprint: await fingerprintDeviceToken(keys, normalized),
  };
}

/**
 * Decrypt the token and verify its fingerprint against the row. Throw on missing keys, tampering,
 * or ciphertext copied from another row.
 */
export async function openDeviceToken(
  keys: DeviceTokenKeys,
  stored: DeviceTokenBinding & { ciphertext: string; fingerprint: string },
): Promise<string> {
  const parts = stored.ciphertext.split(".");
  const [version, keyId, ivText, bodyText] = parts;
  if (
    parts.length !== 4 ||
    version !== CIPHERTEXT_VERSION ||
    keyId === undefined ||
    ivText === undefined ||
    bodyText === undefined
  ) {
    throw new DeviceTokenCiphertextError("invalid device token ciphertext");
  }
  const key = keys.keys.get(keyId);
  if (key === undefined) throw new DeviceTokenCiphertextError("unknown device token key");
  const iv = fromBase64Url(ivText);
  const body = fromBase64Url(bodyText);
  if (iv.length !== IV_BYTES || body.length <= GCM_TAG_BYTES)
    throw new DeviceTokenCiphertextError("invalid device token ciphertext");

  let token: string;
  try {
    const plaintext = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv, additionalData: additionalData(keyId, stored) },
      key,
      body,
    );
    token = normalizeDeviceToken(
      new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(plaintext),
    );
  } catch {
    throw new DeviceTokenCiphertextError("device token ciphertext cannot be decrypted");
  }
  if ((await fingerprintDeviceToken(keys, token)) !== stored.fingerprint) {
    throw new DeviceTokenCiphertextError("device token does not match its fingerprint");
  }
  return token;
}

/**
 * Additional authenticated data binds ciphertext to its purpose, version, key ID, and device row
 * (installation, environment, topic).
 */
function additionalData(keyId: string, binding: DeviceTokenBinding): Uint8Array {
  return new TextEncoder().encode(
    JSON.stringify([
      "twitter-studio/apns-device-token",
      CIPHERTEXT_VERSION,
      keyId,
      binding.installationId,
      binding.apnsEnvironment,
      binding.topic,
    ]),
  );
}

function parseJson<T>(schema: z.ZodType<T>, json: string, name: string): T {
  try {
    return schema.parse(JSON.parse(json));
  } catch {
    throw new DeviceTokenKeyError(`invalid ${name}`);
  }
}

function decodeKey(encoded: string | undefined, name: string): Uint8Array<ArrayBuffer> {
  // Treat missing secrets (undefined) and Base64 values of the wrong length as key configuration
  // errors.
  if (encoded === undefined || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) {
    throw new DeviceTokenKeyError(`${name} is not Base64`);
  }
  let bytes: Uint8Array<ArrayBuffer>;
  try {
    bytes = Uint8Array.from(atob(encoded), (char) => char.charCodeAt(0));
  } catch {
    throw new DeviceTokenKeyError(`${name} is not Base64`);
  }
  if (bytes.length !== KEY_BYTES)
    throw new DeviceTokenKeyError(`${name} must be ${KEY_BYTES} bytes`);
  return bytes;
}

function toBase64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

function fromBase64Url(encoded: string): Uint8Array<ArrayBuffer> {
  // Validate characters first because atob ignores whitespace.
  if (!BASE64URL.test(encoded))
    throw new DeviceTokenCiphertextError("invalid device token ciphertext");
  try {
    return Uint8Array.from(atob(encoded.replaceAll("-", "+").replaceAll("_", "/")), (char) =>
      char.charCodeAt(0),
    );
  } catch {
    throw new DeviceTokenCiphertextError("invalid device token ciphertext");
  }
}
