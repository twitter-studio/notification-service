import { ApnsClient } from "../apns/client";
import { ApnsPushGateway } from "../apns/gateway";
import { appleAppAttest } from "../security/app-attest/verifier";
import { createSwiftRelay } from "./relay";

/** One client per isolate, because APNs refuses JWTs that change too often (ADR-0011). */
let current: { configuration: string | undefined; client: ApnsClient } | undefined;
function apnsClient(configuration: string | undefined) {
  if (current === undefined || current.configuration !== configuration)
    current = { configuration, client: new ApnsClient(configuration) };
  return current.client;
}

/**
 * The Swift version of the relay, which is incomplete. `wrangler.jsonc` still deploys
 * `src/index.ts`.
 */
export default createSwiftRelay({
  appAttestVerifier: appleAppAttest,
  sendDeviceVerification: (env) =>
    new ApnsPushGateway(env, { client: apnsClient(env.APNS_PROVIDER_KEYS) }).sendDeviceVerification,
});
