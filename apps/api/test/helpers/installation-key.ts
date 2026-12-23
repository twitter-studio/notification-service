import { fromBase64Url } from "../../src/security/encoding";

// Tests compose the messages that the app signs with this, and read keys and signatures as the relay does in
// Swift (Sources/RelayCore/InstallationKey.swift).
// Device installation key (ECDSA P-256), generated in the iOS Secure Enclave via CryptoKit's
// SecureEnclave.P256.Signing (ADR-0006). Accept the Base64URL-encoded X9.63 uncompressed point (65
// bytes starting with 0x04) and Base64URL-encoded 64-byte r‖s signature (CryptoKit
// rawRepresentation). Separate the purpose and signed fields with newlines.

/** Invalid public key format (422). */
export class InvalidInstallationKeyError extends Error {
  override name = "InvalidInstallationKeyError";
}

/** Parse and validate a public key. Throw on invalid format. */
export function parseInstallationPublicKey(encoded: string): Uint8Array<ArrayBuffer> {
  const bytes = fromBase64Url(encoded);
  if (bytes === undefined || bytes.length !== 65 || bytes[0] !== 0x04) {
    throw new InvalidInstallationKeyError("invalid public key");
  }
  return bytes;
}

/** Bind the enrollment challenge to the public key to prevent signature reuse for another key. */
export function enrollmentMessage(challenge: string, publicKey: string): string {
  return ["twitter-studio/enroll/v1", challenge, publicKey].join("\n");
}

/** Bind the session renewal challenge to the installation. */
export function sessionMessage(challenge: string, installationId: string): string {
  return ["twitter-studio/session/v1", challenge, installationId].join("\n");
}

/**
 * For APNs device registration, sign the challenge, installation, environment, topic, lowercase
 * hex token, and opt-in value (`true`, `false`, or empty if omitted). A session alone cannot
 * change the token, environment, or settings.
 */
export function deviceMessage(
  challenge: string,
  installationId: string,
  device: {
    apnsEnvironment: string;
    topic: string;
    apnsToken: string;
    enabled?: boolean | undefined;
  },
): string {
  return [
    "twitter-studio/device/v1",
    challenge,
    installationId,
    device.apnsEnvironment,
    device.topic,
    device.apnsToken,
    device.enabled === undefined ? "" : String(device.enabled),
  ].join("\n");
}

/** Rotating a relay credential requires a device key signature in addition to a session. */
export function relayCredentialMessage(challenge: string, installationId: string): string {
  return ["twitter-studio/relay-credential/v1", challenge, installationId].join("\n");
}

/** Verify the signature. Return false for off-curve public keys or malformed signatures. */
export async function verifyInstallationSignature(
  publicKey: Uint8Array<ArrayBuffer>,
  message: string,
  signature: string,
): Promise<boolean> {
  const signatureBytes = fromBase64Url(signature);
  if (signatureBytes === undefined || signatureBytes.length !== 64) return false;
  try {
    const key = await crypto.subtle.importKey(
      "raw",
      publicKey,
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"],
    );
    return await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      key,
      signatureBytes,
      new TextEncoder().encode(message),
    );
  } catch {
    return false;
  }
}

/**
 * A dedicated signature for account deletion prevents replay of signatures from other operations.
 */
export function deleteAccountMessage(challenge: string, installationId: string): string {
  return ["twitter-studio/delete-account/v1", challenge, installationId].join("\n");
}
