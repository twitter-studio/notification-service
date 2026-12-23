import { toBase64Url } from "../../src/security/encoding";
import { fixture, keys, newAuthorities } from "../../test/security/app-attest/fixtures";

/** Both versions trust these in a test file. */
export const authorities = await newAuthorities();

export type Proof = { kind: "attestation" | "assertion"; key_id: string; data: string };
/** Makes a proof for a signed message. */
export type Prove = (message: string) => Promise<Proof>;

/** A new App Attest key on a made-up device. */
export async function newAppAttestKey(options: Parameters<typeof fixture>[0] = {}) {
  const pair = await keys();
  const forMessage = (message: string) =>
    fixture({
      authorities,
      keys: pair,
      clientData: new TextEncoder().encode(message),
      ...options,
    });
  const id = toBase64Url((await forMessage("")).input.keyId);
  const attest: Prove = async (message) => {
    const { object } = (await forMessage(message)).input;
    return { kind: "attestation", key_id: id, data: toBase64Url(object) };
  };
  const assert =
    (counter: number): Prove =>
    async (message) => {
      const object = await (await forMessage(message)).assertion(counter);
      return { kind: "assertion", key_id: id, data: toBase64Url(object) };
    };
  return { id, pair, attest, assert, forMessage };
}
