import { createExecutionContext } from "cloudflare:test";
import { env as testEnv } from "cloudflare:workers";
import type { AppOptions } from "../../src/app";
import { notConfiguredVerificationSender } from "../../src/devices/verification";
import { appleAppAttest } from "../../src/security/app-attest/verifier";
import { createSwiftRelay } from "../../src/swift/relay";

export * from "../../src/app";

/** Replaces `createApp` in `test/` so that those tests check the Swift version (vitest.config.ts). */
export function createApp(options: AppOptions = {}) {
  const {
    appAttestVerifier = appleAppAttest,
    sendDeviceVerification = notConfiguredVerificationSender,
    ...rest
  } = options;
  if (Object.keys(rest).length > 0) throw new Error("The Swift version has no such option yet");
  const relay = createSwiftRelay({
    appAttestVerifier,
    sendDeviceVerification: () => sendDeviceVerification,
  });
  const fetch = (request: Request, env: Env = testEnv, context = createExecutionContext()) =>
    relay.fetch(request as never, env, context);
  return {
    fetch,
    request: (input: string | Request, init?: RequestInit, env?: Env) =>
      fetch(
        new Request(typeof input === "string" ? new URL(input, "http://localhost") : input, init),
        env,
      ),
  };
}
