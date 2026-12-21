import { describe, expect, it } from "vitest";
import {
  enrollmentMessage,
  parseInstallationPublicKey,
  verifyInstallationSignature,
} from "../../src/security/installation-key";

// CryptoKit P256.Signing fixtures generated with Swift on macOS in November 2026 for iOS
// compatibility. The private key was discarded immediately. Encode the public x963Representation
// and the rawRepresentation and derRepresentation signatures as unpadded Base64URL.
const CRYPTOKIT = {
  publicKey:
    "BBx9BKRpzq8IUWlvUFWMZN5TBlmmctJmeqgCnxNRxdhVNJ7LU5YauHZYcecnf35rvPVGi0-k9nAK2M3kVeXVFaQ",
  challenge: "c1.fixture-challenge.fixture-mac",
  rawSignature:
    "iYifwBjWR_oNr2hvBx6xSo2vC4uL1j8F7uOZn8OCA9o_rioE7AhdKgTAp1qbFYL34bnaIQUlPxP0u4078-JlPQ",
  derSignature:
    "MEUCIQCJiJ_AGNZH-g2vaG8HHrFKja8Li4vWPwXu45mfw4ID2gIgP64qBOwIXSoEwKdamxWC9-G52iEFJT8T9LuNO_PiZT0",
};

describe("Device key signatures", () => {
  it("verifies a CryptoKit public key (x963Representation) and signature (rawRepresentation)", async () => {
    const publicKey = parseInstallationPublicKey(CRYPTOKIT.publicKey);
    const message = enrollmentMessage(CRYPTOKIT.challenge, CRYPTOKIT.publicKey);

    expect(await verifyInstallationSignature(publicKey, message, CRYPTOKIT.rawSignature)).toBe(
      true,
    );
    expect(
      await verifyInstallationSignature(publicKey, `${message}x`, CRYPTOKIT.rawSignature),
    ).toBe(false);
  });

  it("rejects DER signatures (derRepresentation or SecKeyCreateSignature format)", async () => {
    const publicKey = parseInstallationPublicKey(CRYPTOKIT.publicKey);
    const message = enrollmentMessage(CRYPTOKIT.challenge, CRYPTOKIT.publicKey);

    expect(await verifyInstallationSignature(publicKey, message, CRYPTOKIT.derSignature)).toBe(
      false,
    );
  });
});
