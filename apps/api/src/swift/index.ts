import { ApnsPushGateway } from "../apns/gateway";
import { appleAppAttest } from "../security/app-attest/verifier";
import { createSwiftRelay } from "./relay";

/**
 * The Swift version of the relay, which is incomplete. `wrangler.jsonc` still deploys
 * `src/index.ts`.
 */
export default createSwiftRelay({
  appAttestVerifier: appleAppAttest,
  sendDeviceVerification: (env) => new ApnsPushGateway(env).sendDeviceVerification,
});
