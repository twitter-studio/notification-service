import { appleAppAttest } from "../security/app-attest/verifier";
import { instantiate } from "./generated/instantiate.js";
import module from "./generated/NotificationRelay.wasm";
import { startSwift } from "./host";
import { relayHandler } from "./relay";

/**
 * The Swift version of the relay, which is incomplete. `wrangler.jsonc` still deploys
 * `src/index.ts`.
 */
export default relayHandler(await startSwift(module, instantiate), appleAppAttest);
