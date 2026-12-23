import { appleAppAttest } from "../security/app-attest/verifier";
import { instantiate } from "./generated/instantiate.js";
import module from "./generated/NotificationRelay.wasm";
import { startSwift } from "./host";
import { relayHandler } from "./relay";
import { warmUp } from "./warm";

const swift = await startSwift(module, instantiate);
try {
  await warmUp(swift);
} catch (error) {
  // The program cannot be trusted after a trap.
  if (error instanceof WebAssembly.RuntimeError) throw error;
  // A slower first event is better than a relay that does not start.
  console.error(JSON.stringify({ event: "warm_up_failed" }));
}

/**
 * The Swift version of the relay, which is incomplete. `wrangler.jsonc` still deploys
 * `src/index.ts`.
 */
export default relayHandler(swift, appleAppAttest);
