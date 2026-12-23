import { env } from "cloudflare:workers";
import { loadDeviceTokenKeys, sealDeviceToken } from "../../src/security/device-token";
import { enrollNewDevice } from "../../test/helpers/api";
import { insertVerifiedDevice } from "../../test/helpers/rows";
import { run } from "./versions";

export const topic = env.APNS_TOPICS;

/** Enrolls a verified device, whose token the test encrypted as the app's registration would be. */
export async function withDevice(apnsEnvironment: "sandbox" | "production" = "sandbox") {
  const owner = await enrollNewDevice();
  const token = Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  const { installation_id: installationId } = owner.enrolled;
  const binding = { installationId, apnsEnvironment, topic };
  const sealed = await sealDeviceToken(await loadDeviceTokenKeys(env), token, binding);
  const deviceId = await insertVerifiedDevice({ ...binding, ...sealed });
  await run("UPDATE devices SET verified_at = 5 WHERE id = ?1", deviceId);
  return { owner, token, deviceId, fingerprint: sealed.fingerprint };
}
