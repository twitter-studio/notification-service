import { instantiate } from "./generated/instantiate.js";
import module from "./generated/NotificationRelay.wasm";
import { startSwift } from "./host";

const swift = await startSwift(module, instantiate);

/**
 * The Swift version of the relay, which is incomplete. `wrangler.jsonc` still deploys
 * `src/index.ts`.
 */
export default {
  fetch: (request, env, context) => swift.fetch(request, env, context),
} satisfies ExportedHandler<Env>;
