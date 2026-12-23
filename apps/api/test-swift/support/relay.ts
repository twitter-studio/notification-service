import type {
  DeviceVerificationPush,
  DeviceVerificationSender,
} from "../../src/devices/verification";
import type { OutgoingNotification } from "../../src/notifications/payload";
import type { PushGateway, PushTarget } from "../../src/notifications/push";
import { toBase64Url } from "../../src/security/encoding";
import { startSwift } from "../../src/swift/host";
import { relayHandler } from "../../src/swift/relay";
import { instantiate } from "../generated/instantiate.js";
import module from "../generated/TestRelay.wasm";
import { checkResponse } from "./contract";

const swift = await startSwift(module, instantiate);

export type SwiftRelayOptions = {
  /** DER certificates to trust instead of Apple's. Only TestRelay.swift reads them. */
  appAttestRoots?: { attestation: Uint8Array; receipt: Uint8Array } | undefined;
  gateway: () => { push: PushGateway; sendDeviceVerification: DeviceVerificationSender };
  sendBudgetMs?: number;
};

/** Answers the pushes of TestRelay.swift. */
function apnsService({ gateway }: SwiftRelayOptions) {
  return {
    async fetch(request: Request): Promise<Response> {
      try {
        const { push, sendDeviceVerification } = gateway();
        if (new URL(request.url).pathname === "/verification")
          return Response.json(
            await sendDeviceVerification(await request.json<DeviceVerificationPush>()),
          );
        const { target, notification, timeout } = await request.json<{
          target: PushTarget;
          notification: OutgoingNotification;
          timeout: number;
        }>();
        const signal = AbortSignal.timeout(timeout);
        return Response.json(await push(target, notification, { signal }));
      } catch {
        return new Response(null, { status: 500 });
      }
    },
  };
}

/** The Swift relay with the pushes that a test decides. */
export function createSwiftRelay(options: SwiftRelayOptions) {
  const relay = relayHandler(swift);
  const roots = options.appAttestRoots && {
    APP_ATTEST_ROOTS: JSON.stringify({
      attestation: toBase64Url(options.appAttestRoots.attestation),
      receipt: toBase64Url(options.appAttestRoots.receipt),
    }),
  };
  return {
    async fetch(request, env, context) {
      const response = await relay.fetch(
        request,
        Object.assign({}, env, {
          APNS_GATEWAY: apnsService(options),
          ...roots,
          ...(options.sendBudgetMs === undefined
            ? {}
            : { SEND_BUDGET_MS: String(options.sendBudgetMs) }),
        }),
        context,
      );
      await checkResponse(request as unknown as Request, response);
      return response;
    },
  } satisfies ExportedHandler<Env>;
}
