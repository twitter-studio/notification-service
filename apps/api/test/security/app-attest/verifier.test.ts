import { decode, encode } from "cborg";
import { describe, expect, it } from "vitest";
import { InvalidAppAttest } from "../../../src/security/app-attest/data";
import { appleAppAttest, createAppAttestVerifier } from "../../../src/security/app-attest/verifier";
import { fixture } from "./fixtures";

describe("Apple App Attest verification", () => {
  it("verifies real certificate and CMS signatures and returns the authenticated public key and receipt", async () => {
    const test = await fixture();
    const result = await test.verifier.attestation(test.input);
    expect(result.publicKey).toEqual(test.point);
    expect(result.keyId).toEqual(test.input.keyId);
    expect(result.receipt).toEqual(test.receipt);
    expect(result.counter).toBe(0);
  });
  it.each(["challenge", "key_id", "app_id", "environment", "expired_receipt"] as const)(
    "rejects a mismatched %s",
    async (kind) => {
      const test = await fixture();
      let input: Parameters<typeof test.verifier.attestation>[0] = test.input;
      if (kind === "challenge") input = { ...input, clientData: new Uint8Array([1]) };
      if (kind === "key_id") input = { ...input, keyId: new Uint8Array(32) };
      if (kind === "app_id")
        input = { ...input, policy: { ...input.policy, appId: "OTHERTEAM1.com.example.attest" } };
      if (kind === "environment")
        return expect(
          test.verifier.attestation({
            ...input,
            policy: { ...input.policy, environment: "production" },
          }),
        ).rejects.toThrow(InvalidAppAttest);
      if (kind === "expired_receipt")
        input = { ...input, now: new Date(input.now.getTime() + 300001) };
      await expect(test.verifier.attestation(input)).rejects.toThrow(InvalidAppAttest);
    },
  );
  it("verifies the assertion signature and increasing counter and rejects replay", async () => {
    const test = await fixture();
    const object = await test.assertion(1);
    const input = {
      object,
      publicKey: test.point,
      previousCounter: 0,
      clientData: test.input.clientData,
      policy: test.input.policy,
    };
    expect(await test.verifier.assertion(input)).toBe(1);
    await expect(test.verifier.assertion({ ...input, previousCounter: 1 })).rejects.toThrow(
      InvalidAppAttest,
    );
    await expect(
      test.verifier.assertion({ ...input, clientData: new Uint8Array([0]) }),
    ).rejects.toThrow(InvalidAppAttest);
  });
});

it.each([
  ["4", 4],
  ["9", 2],
] as const)(
  "accepts build %s of the same production app for enrollment and session renewal",
  async (bundleVersion, category) => {
    const test = await fixture({ environment: "production", bundleVersion, category });
    expect((await test.verifier.attestation(test.input)).counter).toBe(0);
    expect(
      await test.verifier.assertion({
        object: await test.assertion(1),
        publicKey: test.point,
        previousCounter: 0,
        clientData: test.input.clientData,
        policy: test.input.policy,
      }),
    ).toBe(1);
  },
);

it.each([
  "certificate_signature",
  "receipt_signature",
  "counter",
  "credential_id",
  "trailing_cbor",
] as const)("rejects attestation with tampered %s and omits input from errors", async (kind) => {
  const test = await fixture();
  const value: unknown = decode(test.input.object, { useMaps: true });
  if (!(value instanceof Map)) throw new Error("map expected");
  const statement: unknown = value.get("attStmt");
  if (!(statement instanceof Map)) throw new Error("map expected");
  if (kind === "certificate_signature") {
    const chain: unknown = statement.get("x5c");
    if (!Array.isArray(chain) || !(chain[0] instanceof Uint8Array))
      throw new Error("chain expected");
    const cert = new Uint8Array(chain[0]);
    cert[cert.length - 1] = (cert.at(-1) ?? 0) ^ 1;
    chain[0] = cert;
  }
  if (kind === "receipt_signature") {
    const original: unknown = statement.get("receipt");
    if (!(original instanceof Uint8Array)) throw new Error("receipt expected");
    const receipt = new Uint8Array(original);
    receipt[receipt.length - 1] = (receipt.at(-1) ?? 0) ^ 1;
    statement.set("receipt", receipt);
  }
  if (kind === "counter" || kind === "credential_id") {
    const original: unknown = value.get("authData");
    if (!(original instanceof Uint8Array)) throw new Error("bytes expected");
    const data = new Uint8Array(original);
    data[kind === "counter" ? 36 : 55] = 1;
    value.set("authData", data);
  }
  const encoded = encode(value);
  const object = kind === "trailing_cbor" ? new Uint8Array([...encoded, 0]) : encoded;
  await expect(test.verifier.attestation({ ...test.input, object })).rejects.toThrow(
    "invalid_app_attest",
  );
});
it("rejects arbitrary self-signed CAs as Apple trust anchors", async () => {
  const test = await fixture();
  await expect(appleAppAttest.attestation(test.input)).rejects.toThrow(InvalidAppAttest);
  const verifier = createAppAttestVerifier({
    attestation: test.receiptRoot.cert,
    receipt: test.receiptRoot.cert,
  });
  await expect(verifier.attestation(test.input)).rejects.toThrow(InvalidAppAttest);
});

it.each([0x40, 0xc0])(
  "verifies signed extensions with attestation flags=%i, including Apple's published example",
  async (flags) => {
    const test = await fixture({ attestationFlags: flags });
    expect((await test.verifier.attestation(test.input)).counter).toBe(0);
    const invalid = await fixture({ attestationFlags: flags, category: 1 });
    await expect(invalid.verifier.attestation(invalid.input)).rejects.toThrow(InvalidAppAttest);
  },
);
it.each([0x00, 0x80, 0xc0])(
  "verifies extensions and signatures with assertion flags=%i",
  async (flags) => {
    const test = await fixture({ assertionFlags: flags });
    expect(
      await test.verifier.assertion({
        object: await test.assertion(1),
        publicKey: test.point,
        previousCounter: 0,
        clientData: test.input.clientData,
        policy: test.input.policy,
      }),
    ).toBe(1);
    const invalid = await fixture({ assertionFlags: flags, category: 1 });
    await expect(
      invalid.verifier.assertion({
        object: await invalid.assertion(1),
        publicKey: invalid.point,
        previousCounter: 0,
        clientData: invalid.input.clientData,
        policy: invalid.input.policy,
      }),
    ).rejects.toThrow(InvalidAppAttest);
    await expect(
      test.verifier.assertion({
        object: await test.assertion(1),
        publicKey: test.point,
        previousCounter: 0,
        clientData: new TextEncoder().encode("wrong"),
        policy: test.input.policy,
      }),
    ).rejects.toThrow(InvalidAppAttest);
  },
);
it.each([0x40, 0x81, 0xc1, 0xff])("rejects unsupported assertion flags=%i", async (flags) => {
  const test = await fixture({ assertionFlags: flags });
  await expect(
    test.verifier.assertion({
      object: await test.assertion(1),
      publicKey: test.point,
      previousCounter: 0,
      clientData: test.input.clientData,
      policy: test.input.policy,
    }),
  ).rejects.toThrow(InvalidAppAttest);
});
it.each([0x00, 0x41, 0xc1, 0xff])(
  "rejects flags=%i inconsistent with attestation",
  async (flags) => {
    const test = await fixture({ attestationFlags: flags });
    await expect(test.verifier.attestation(test.input)).rejects.toThrow(InvalidAppAttest);
  },
);

it("rejects assertions signed directly over the combined data instead of the nonce", async () => {
  const test = await fixture({ assertionSignatureInput: "composite" });
  await expect(
    test.verifier.assertion({
      object: await test.assertion(1),
      publicKey: test.point,
      previousCounter: 0,
      clientData: test.input.clientData,
      policy: test.input.policy,
    }),
  ).rejects.toThrow(InvalidAppAttest);
});
