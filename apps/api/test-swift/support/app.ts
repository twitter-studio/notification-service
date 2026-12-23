import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env as testEnv } from "cloudflare:workers";
import type { AppOptions } from "../../src/app";
import { notConfiguredVerificationSender } from "../../src/devices/verification";
import { notConfiguredPushGateway } from "../../src/notifications/push";
import { appleAppAttest } from "../../src/security/app-attest/verifier";
import { createSwiftRelay } from "../../src/swift/relay";

export * from "../../src/app";

/** Replaces `createApp` in `test/` so that those tests check the Swift version (vitest.config.ts). */
export function createApp(options: AppOptions = {}) {
  const {
    appAttestVerifier = appleAppAttest,
    sendDeviceVerification = notConfiguredVerificationSender,
    push = notConfiguredPushGateway,
    relaySendBudgetMs,
  } = options;
  const relay = createSwiftRelay({
    appAttestVerifier,
    gateway: () => ({ push, sendDeviceVerification }),
    ...(relaySendBudgetMs === undefined ? {} : { sendBudgetMs: relaySendBudgetMs }),
  });
  const fetch = async (request: Request, env: Env = testEnv, context?: ExecutionContext) => {
    const ownContext = createExecutionContext();
    const response = await relay.fetch(request as never, env, context ?? ownContext);
    // Without a context, the TypeScript version waits for background writes too.
    if (context === undefined) await waitOnExecutionContext(ownContext);
    return response;
  };
  return {
    fetch,
    request: (input: string | Request, init?: RequestInit, env?: Env) =>
      fetch(
        new Request(typeof input === "string" ? new URL(input, "http://localhost") : input, init),
        env,
      ),
  };
}
