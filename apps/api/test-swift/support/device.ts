import { env } from "cloudflare:workers";
import { createDb, registerDeviceToken } from "@notification-service/db";
import { loadDeviceTokenKeys, sealDeviceToken } from "../../src/security/device-token";
import { consumedChallenge } from "../../test/db/helpers";
import { enrollNewDevice } from "../../test/helpers/api";
import { run } from "./versions";

export const topic = env.APNS_TOPICS;

/** Enrolls a verified device, whose token the TypeScript version encrypted. */
export async function withDevice(apnsEnvironment: "sandbox" | "production" = "sandbox") {
  const owner = await enrollNewDevice();
  const token = Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  const { account_id: accountId, installation_id: installationId } = owner.enrolled;
  const binding = { installationId, apnsEnvironment, topic };
  const sealed = await sealDeviceToken(await loadDeviceTokenKeys(env), token, binding);
  const registered = await registerDeviceToken(createDb(env.DB), {
    accountId,
    ...binding,
    apnsTokenCiphertext: sealed.ciphertext,
    tokenFingerprint: sealed.fingerprint,
    challenge: consumedChallenge(),
  });
  if (registered.kind !== "registered") throw new Error("not registered");
  await run("UPDATE devices SET verified_at = 5 WHERE id = ?1", registered.deviceId);
  return { owner, token, deviceId: registered.deviceId, fingerprint: sealed.fingerprint };
}
