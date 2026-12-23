import { exports } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { createApp, MAX_BODY_BYTES } from "../src/app";
import { expectSame } from "./support/recorded";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Everything a client or a log reader can observe, without the random request ID. */
async function observe(send: (request: Request) => Promise<Response> | Response, request: Request) {
  const log = vi.spyOn(console, "info").mockImplementation(() => {});
  const response = await send(request);
  const text = await response.text();
  const id = response.headers.get("X-Request-Id") ?? "";
  expect(id).toMatch(UUID);
  const logs = structuredClone(log.mock.calls);
  log.mockRestore();
  return JSON.parse(
    JSON.stringify({
      status: response.status,
      headers: Object.fromEntries(response.headers),
      text,
      logs,
    }).replaceAll(id, "<request id>"),
  );
}

const url = "https://notification.test";
const big = "x".repeat(MAX_BODY_BYTES + 1);
const requests: Record<string, () => Request> = {
  "GET /health": () => new Request(`${url}/health`),
  "GET /health with a query": () => new Request(`${url}/health?a=1`),
  "HEAD /health": () => new Request(`${url}/health`, { method: "HEAD" }),
  "POST /health": () => new Request(`${url}/health`, { method: "POST", body: big }),
  "GET /health/": () => new Request(`${url}/health/`),
  "a caller's request ID": () =>
    new Request(`${url}/unknown`, { headers: { "X-Request-Id": "chosen-by-sender" } }),
  "a large body to an unknown path": () => new Request(`${url}/x`, { method: "POST", body: big }),
  "an unknown /v1 path": () => new Request(`${url}/v1/unknown`),
  "the exact path /v1": () => new Request(`${url}/v1`),
  "a large body to /v1": () => new Request(`${url}/v1`, { method: "POST", body: big }),
  "an escaped letter": () => new Request(`${url}/%68ealth`),
  "an escaped /v1 with a large body": () =>
    new Request(`${url}/%761/unknown`, { method: "POST", body: big }),
  "an escaped slash": () => new Request(`${url}/v1%2Funknown`),
  "a doubly escaped letter": () => new Request(`${url}/%2568ealth`),
  "a malformed escape before a valid one": () => new Request(`${url}/%FF/%zz/%68ealth`),
  "a malformed escape inside /v1": () => new Request(`${url}/%761/%FF`),
  "a body at the limit": () =>
    new Request(`${url}/v1/unknown`, { method: "POST", body: big.slice(1) }),
  "a body over the limit": () => new Request(`${url}/v1/unknown`, { method: "POST", body: big }),
};

describe("The Swift version answers like the TypeScript version", () => {
  const app = createApp();

  it.each(Object.entries(requests))("%s", async (_, request) => {
    const typescript = await observe((value) => app.request(value), request());
    const swift = await observe((value) => exports.default.fetch(value), request());

    expectSame(swift, typescript);
  });
});
