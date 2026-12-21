import { toBase64Url } from "../../src/security/encoding";

/**
 * Test device key (ECDSA P-256). Use an uncompressed public point and a 64-byte r‖s signature to
 * match iOS CryptoKit.
 */
export async function newDeviceKey() {
  // Workers types allow either a single key or a pair. This operation generates an ECDSA key pair.
  const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  // Raw export returns an ArrayBuffer. Workers types also allow JWK.
  const publicKey = toBase64Url(
    new Uint8Array((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer),
  );
  return {
    publicKey,
    async sign(message: string): Promise<string> {
      const signature = await crypto.subtle.sign(
        { name: "ECDSA", hash: "SHA-256" },
        pair.privateKey,
        new TextEncoder().encode(message),
      );
      return toBase64Url(new Uint8Array(signature));
    },
  };
}
