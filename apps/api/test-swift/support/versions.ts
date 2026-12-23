import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { vi } from "vitest";
import { createApp } from "../../src/app";
import type { DeviceVerificationPush } from "../../src/devices/verification";
import type { PushGateway } from "../../src/notifications/push";
import { appleAppAttest } from "../../src/security/app-attest/verifier";
import {
  type ChallengePurpose,
  challengeKeyFromEnv,
  issueChallenge,
} from "../../src/security/challenge";
import { createSwiftRelay } from "../../src/swift/relay";
import type { enrollNewDevice } from "../../test/helpers/api";

const sendDeviceVerification = (push: DeviceVerificationPush) => observed.sendCode(push);
const push: PushGateway = (...push) => observed.push(...push);
const typescript = createApp({ push, sendDeviceVerification });
const swift = createSwiftRelay({
  appAttestVerifier: appleAppAttest,
  gateway: () => ({ push, sendDeviceVerification }),
});
export const versions = ["typescript", "swift"] as const;
export type Version = (typeof versions)[number];
export type Owner = Awaited<ReturnType<typeof enrollNewDevice>>;

export const observed = {
  /** The rate-limit keys in the order that requests used them. */
  steps: [] as string[],
  /** Runs after a request has read the installation and before it writes. */
  beforeWrite: async (): Promise<unknown> => undefined,
  /** Sends the verification code. */
  sendCode: async (_: DeviceVerificationPush): Promise<boolean> => true,
  push: (async () => ({ kind: "sent" })) as PushGateway,
};

/** Call it before each test. */
export function resetObserved() {
  observed.steps = [];
  observed.beforeWrite = async () => undefined;
  observed.sendCode = async () => true;
  observed.push = async () => ({ kind: "sent" });
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
}

/** Sends a request to one version. The rate limits allow everything unless `bindings` says otherwise. */
export async function send(
  version: Version,
  method: string,
  path: string,
  options: { headers?: Record<string, string>; body?: unknown; bindings?: object } = {},
) {
  const limiter = (name: string) => ({
    limit: async ({ key }: { key: string }) => {
      observed.steps.push(`${name} ${key}`);
      if (name === "installation") await observed.beforeWrite();
      return { success: true };
    },
  });
  const request = new Request(`https://notification.test${path}`, {
    method,
    headers: { "Content-Type": "application/json", ...options.headers },
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  });
  const bindings = {
    ...env,
    AUTH_RATE_LIMITER: limiter("auth"),
    INSTALLATION_RATE_LIMITER: limiter("installation"),
    TOKEN_RATE_LIMITER: limiter("token"),
    RELAY_RATE_LIMITER: limiter("relay"),
    ...options.bindings,
  } as Env;
  const context = createExecutionContext();
  const response =
    version === "swift"
      ? await swift.fetch(request as never, bindings, context)
      : await typescript.fetch(request, bindings, context);
  const text = await response.text();
  const id = response.headers.get("X-Request-Id") ?? "missing";
  return {
    status: response.status,
    headers: { ...Object.fromEntries(response.headers), "x-request-id": "" },
    text: text.replaceAll(id, "<request id>"),
  };
}

export const bearer = (owner: Owner) => ({
  Authorization: `Bearer ${owner.enrolled.session.token}`,
});
export const run = (sql: string, ...values: unknown[]) =>
  env.DB.prepare(sql)
    .bind(...values)
    .run();
export const challengeFor = async (purpose: ChallengePurpose) =>
  (await issueChallenge(await challengeKeyFromEnv(env), purpose)).challenge;
