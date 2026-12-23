import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env as testEnv } from "cloudflare:workers";
import {
  type DeviceVerificationSender,
  notConfiguredVerificationSender,
} from "../../src/devices/verification";
import { notConfiguredPushGateway, type PushGateway } from "../../src/notifications/push";
import type { newAuthorities } from "../../test/security/app-attest/fixtures";
import { createSwiftRelay } from "./relay";

/** The largest body of most requests. Enrollment and session renewal may be longer (openapi.json). */
export const MAX_BODY_BYTES = 4 * 1024;

/** The bindings, with any text where wrangler.jsonc has one value. */
type Settings = { [Name in keyof Env]: Env[Name] extends string ? string : Env[Name] };

export type AppOptions = {
  /** Made-up App Attest authorities to trust instead of Apple. */
  appAttestVerifier?: Awaited<ReturnType<typeof newAuthorities>>["verifier"];
  /** Takes the place of APNs for verification codes. Not configured by default. */
  sendDeviceVerification?: DeviceVerificationSender;
  /** Takes the place of APNs for notifications. Not configured by default. */
  push?: PushGateway;
  /** How long the relay may spend on the pushes of one event, in milliseconds. */
  relaySendBudgetMs?: number;
};

/** The test program with the pushes and App Attest roots that a test in `test/` decides. */
export function createApp(options: AppOptions = {}) {
  const {
    appAttestVerifier,
    sendDeviceVerification = notConfiguredVerificationSender,
    push = notConfiguredPushGateway,
    relaySendBudgetMs,
  } = options;
  const relay = createSwiftRelay({
    appAttestRoots: appAttestVerifier?.roots,
    gateway: () => ({ push, sendDeviceVerification }),
    ...(relaySendBudgetMs === undefined ? {} : { sendBudgetMs: relaySendBudgetMs }),
  });
  const fetch = async (request: Request, env: Settings = testEnv, context?: ExecutionContext) => {
    const ownContext = createExecutionContext();
    const response = await relay.fetch(request as never, env as Env, context ?? ownContext);
    // Without a context of the test, background writes are finished when this returns.
    if (context === undefined) await waitOnExecutionContext(ownContext);
    return response;
  };
  return {
    fetch,
    request: (input: string | Request, init?: RequestInit, env?: Settings) =>
      fetch(
        new Request(typeof input === "string" ? new URL(input, "http://localhost") : input, init),
        env,
      ),
  };
}
