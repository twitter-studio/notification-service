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

export function createSwiftRelay(verifier: AppAttestVerifier) {
  return {
    fetch: (request, env, context) =>
      swift.fetch(
        request,
        Object.assign({}, env, { APP_ATTEST: appAttestService(env, verifier) }),
        context,
      ),
  } satisfies ExportedHandler<Env>;
}
