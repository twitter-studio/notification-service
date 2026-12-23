import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { appleAppAttest } from "../src/security/app-attest/verifier";
import type { Handlers } from "../src/swift/host";
import { warmRelay } from "../src/swift/start";
import { warmUp } from "../src/swift/warm";
import { signingConfiguration } from "../test/helpers/apns";
import { withDevice } from "./support/device";
import worker from "./support/entry";
import { bearer } from "./support/versions";

// scripts/startup.test.mjs checks that the warm-up runs under the limits for a script that loads.
afterEach(() => {
  vi.restoreAllMocks();
});

const replaced = (): unknown[] => [
  fetch,
  Request,
  Response,
  AbortSignal,
  crypto.randomUUID,
  Math.random,
  // console returns another function each time, unless it is replaced.
  ...["log", "info", "error"].map((name) => Object.hasOwn(console, name)),
];
const context = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;

describe("The warm-up", () => {
  it("restores what it replaced, and fails if a path changed", async () => {
    const before = replaced();
    const during: unknown[][] = [];
    const swift: Handlers = {
      async fetch() {
        during.push(replaced());
        return new Response(null, { status: 500 });
      },
      async queue() {},
      async scheduled() {},
    };
    await expect(warmUp(swift)).rejects.toThrow("Unexpected steps");
    expect(replaced()).toEqual(before);
    for (const [index, value] of before.entries()) expect(during[0]?.[index]).not.toBe(value);
  });

  it("restores what it replaced after a rejection", async () => {
    const before = replaced();
    const fail = async () => {
      throw new Error("broken");
    };
    await expect(warmUp({ fetch: fail, queue: fail, scheduled: fail })).rejects.toThrow("broken");
    expect(replaced()).toEqual(before);
  });

  it("reports a failure with the first event and still answers", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const swift: Handlers = {
      fetch: async () => new Response("answer"),
      async queue() {},
      async scheduled() {},
    };
    const fail = async () => {
      throw new Error("secret");
    };
    const relay = await warmRelay(swift, appleAppAttest, fail);
    expect(errors).not.toHaveBeenCalled();
    for (let count = 0; count < 2; count++) {
      const request = new Request("https://notification.test/health");
      const response = await relay.fetch(request as never, env, context);
      expect(await response.text()).toBe("answer");
    }
    expect(errors.mock.calls).toEqual([['{"event":"warm_up_failed"}']]);
  });

  it("leaves no made-up key, ID, or response behind", async () => {
    const { owner, token } = await withDevice();
    const { json, configuration } = await signingConfiguration();
    vi.spyOn(console, "info").mockImplementation(() => {});
    const requests: Request[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      requests.push(new Request(input, init));
      return new Response();
    });
    const ids = new Set<string | null>();
    for (let count = 0; count < 2; count++) {
      const request = new Request("https://notification.test/v1/notifications/test", {
        method: "POST",
        headers: bearer(owner),
      });
      const bindings = { ...env, APNS_PROVIDER_KEYS: json };
      const response = await worker.fetch(request as never, bindings, context);
      expect(response.status).toBe(200);
      ids.add(response.headers.get("X-Request-Id"));
    }
    expect(requests.map(({ url }) => url)).toEqual(
      Array(2).fill(`https://api.sandbox.push.apple.com/3/device/${token}`),
    );
    for (const { headers } of requests) {
      const [header = ""] = headers.get("authorization")?.slice(7).split(".") ?? [];
      expect(JSON.parse(atob(header)).kid).toBe(configuration.key_id);
      ids.add(headers.get("apns-id"));
    }
    expect(ids.size).toBe(4);
    expect([...ids].join()).not.toContain("00000000-0000-4000-8000-000000000001");
  });
});
