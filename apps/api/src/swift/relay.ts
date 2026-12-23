import type { DeviceVerificationPush, DeviceVerificationSender } from "../devices/verification";
import { ProblemError } from "../problem";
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
  sendDeviceVerification: (env: Env) => DeviceVerificationSender;
};

/** Sends pushes for Swift until APNs moves there. */
function apnsService(env: Env, options: SwiftRelayOptions) {
  return {
    async fetch(request: Request): Promise<Response> {
      try {
        const push = await request.json<DeviceVerificationPush>();
        return Response.json(await options.sendDeviceVerification(env)(push));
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
  });
}

export function createSwiftRelay(options: SwiftRelayOptions) {
  return {
    fetch: (request, env, context) => swift.fetch(request, swiftEnv(env, options), context),
  } satisfies ExportedHandler<Env>;
}
