import { appleAppAttest } from "../security/app-attest/verifier";
import { instantiate } from "./generated/instantiate.js";
import module from "./generated/NotificationRelay.wasm";
import { startSwift } from "./host";
import { warmRelay } from "./start";

/**
 * The Swift version of the relay. `wrangler.jsonc` still names `src/index.ts`, and only the sandbox can
 * deploy this one (ADR-0017).
 */
export default await warmRelay(await startSwift(module, instantiate), appleAppAttest);
