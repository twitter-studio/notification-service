import type { Handlers } from "./host";

/**
 * What Swift sees as its environment. `PUBLIC_TRIAL` blocks enrollment and delivery whatever its
 * value is (ADR-0015), and Swift reads only text settings.
 */
function swiftEnv(env: Env): Env {
  return Object.assign({}, env, "PUBLIC_TRIAL" in env ? { PUBLIC_TRIAL: "present" } : {});
}

export function relayHandler(swift: Handlers) {
  return {
    fetch: (request, env, context) => swift.fetch(request, swiftEnv(env), context),
    queue: (batch, env, context) => swift.queue(batch, swiftEnv(env), context),
    scheduled: (controller, env, context) => swift.scheduled(controller, swiftEnv(env), context),
  } satisfies ExportedHandler<Env>;
}
