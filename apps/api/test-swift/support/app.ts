import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env as testEnv } from "cloudflare:workers";
import type { AppOptions } from "../../src/app";
import { notConfiguredVerificationSender } from "../../src/devices/verification";
import { notConfiguredPushGateway } from "../../src/notifications/push";
import type { AppAttestVerifier } from "../../src/security/app-attest/registration";
import type { newAuthorities } from "../../test/security/app-attest/fixtures";
import { createSwiftRelay } from "./relay";

export * from "../../src/app";

/** A verifier in `test/` for the Swift version, which cannot call it, so take only its roots. */
function rootsOf(verifier: AppAttestVerifier | undefined) {
  if (verifier === undefined) return undefined;
  const { roots } = verifier as Partial<Awaited<ReturnType<typeof newAuthorities>>["verifier"]>;
  if (!roots) throw new Error("The Swift version needs the roots of the verifier");
  return roots;
}

/** Replaces `createApp` in `test/` so that those tests check the Swift version (vitest.config.ts). */
export function createApp(options: AppOptions = {}) {
  const {
    appAttestVerifier,
    sendDeviceVerification = notConfiguredVerificationSender,
    push = notConfiguredPushGateway,
    relaySendBudgetMs,
  } = options;
  const relay = createSwiftRelay({
    appAttestRoots: rootsOf(appAttestVerifier),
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
