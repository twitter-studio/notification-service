import type { DeviceVerificationPush, DeviceVerificationSender } from "../devices/verification";
import type { OutgoingNotification } from "../notifications/payload";
import type { PushGateway, PushTarget } from "../notifications/push";
import { ProblemError } from "../problem";
import { SEND_BUDGET_MS } from "../routes/notifications";
import { type AppAttestVerifier, registrationProof } from "../security/app-attest/registration";
import { instantiate } from "./generated/instantiate.js";
import module from "./generated/NotificationRelay.wasm";
import { startSwift } from "./host";

const swift = await startSwift(module, instantiate);

type ProofRequest = Pick<
  Parameters<typeof registrationProof>[0],
  "proof" | "existing" | "clientData"
> & { now: number };

/**
 * App Attest verification stays in TypeScript for now (ADR-0017). Swift reaches it like a service
 * binding and has already checked the shape of the proof.
 */
function appAttestService(env: Env, verifier: AppAttestVerifier) {
  return {
    async fetch(request: Request): Promise<Response> {
      const { proof, existing, clientData, now } = await request.json<ProofRequest>();
      try {
        const input = { proof, existing, clientData, env, verifier, now: new Date(now) };
        return Response.json(await registrationProof(input));
      } catch (error) {
        // Anything else is a failure of the relay itself, whose message must not reach the logs.
        if (!(error instanceof ProblemError)) return new Response(null, { status: 500 });
        const { status, title, detail } = error;
        return Response.json({ title, detail }, { status });
      }
    },
  };
}

/** What the Swift version still leaves to TypeScript (ADR-0017). */
export type SwiftRelayOptions = {
  appAttestVerifier: AppAttestVerifier;
  gateway: (env: Env) => { push: PushGateway; sendDeviceVerification: DeviceVerificationSender };
  /** Time to deliver one event to all devices. */
  sendBudgetMs?: number;
};

/** Sends pushes for Swift until APNs moves there. */
function apnsService(env: Env, options: SwiftRelayOptions) {
  return {
    async fetch(request: Request): Promise<Response> {
      try {
        const gateway = options.gateway(env);
        if (new URL(request.url).pathname === "/verification")
          return Response.json(
            await gateway.sendDeviceVerification(await request.json<DeviceVerificationPush>()),
          );
        const { target, notification, timeout } = await request.json<{
          target: PushTarget;
          notification: OutgoingNotification;
          timeout: number;
        }>();
        const signal = AbortSignal.timeout(timeout);
        return Response.json(await gateway.push(target, notification, { signal }));
      } catch {
        // The message could contain the token or the code.
        return new Response(null, { status: 500 });
      }
    },
  };
}

/**
 * What Swift sees as its environment. `PUBLIC_TRIAL` blocks enrollment and delivery whatever its
 * value is (ADR-0015), and Swift reads only text settings.
 */
function swiftEnv(env: Env, options: SwiftRelayOptions): Env {
  return Object.assign({}, env, "PUBLIC_TRIAL" in env ? { PUBLIC_TRIAL: "present" } : {}, {
    APP_ATTEST: appAttestService(env, options.appAttestVerifier),
    APNS_GATEWAY: apnsService(env, options),
    SEND_BUDGET_MS: String(options.sendBudgetMs ?? SEND_BUDGET_MS),
  });
}

export function createSwiftRelay(options: SwiftRelayOptions) {
  return {
    fetch: (request, env, context) => swift.fetch(request, swiftEnv(env, options), context),
  } satisfies ExportedHandler<Env>;
}
