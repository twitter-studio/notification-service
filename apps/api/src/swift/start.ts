import type { AppAttestVerifier } from "../security/app-attest/registration";
import type { Handlers } from "./host";
import { relayHandler } from "./relay";
import { warmUp } from "./warm";

/**
 * Warms the program up and returns the relay. A slower first event is better than a relay that does not
 * start, so it continues if the warm-up reports a failure. After a trap in Swift, or an exception from the
 * runtime that Swift does not expect, the promise never settles. Then the script does not load, which
 * Cloudflare reports on deployment.
 */
export async function warmRelay(swift: Handlers, verifier: AppAttestVerifier, warm = warmUp) {
  const relay = relayHandler(swift, verifier);
  let isFailureUnreported = false;
  try {
    await warm(swift);
  } catch {
    isFailureUnreported = true;
  }
  // Workers Logs may drop what a script logs while it loads, so wait for the first event.
  const report = () => {
    if (!isFailureUnreported) return;
    isFailureUnreported = false;
    console.error(JSON.stringify({ event: "warm_up_failed" }));
  };
  return {
    fetch(request, env, context) {
      report();
      return relay.fetch(request, env, context);
    },
    queue(batch, env, context) {
      report();
      return relay.queue(batch, env, context);
    },
    scheduled(controller, env, context) {
      report();
      return relay.scheduled(controller, env, context);
    },
  } satisfies ExportedHandler<Env>;
}
