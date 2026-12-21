import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import worker from "../src/index";

describe("API availability and APNs configuration", () => {
  it("keeps health available without an APNs secret", async () => {
    const missing = { ...env };
    Reflect.deleteProperty(missing, "APNS_PROVIDER_KEYS");
    const response = await worker.fetch(
      new Request("https://notification.test/health"),
      missing,
      createExecutionContext(),
    );
    expect(response.status).toBe(200);
  });
  it("preserves health and authentication error responses if APNs configuration is invalid", async () => {
    const invalid = { ...env, APNS_PROVIDER_KEYS: "invalid-private-input" };
    const health = await worker.fetch(
      new Request("https://notification.test/health"),
      invalid,
      createExecutionContext(),
    );
    expect(health.status).toBe(200);
    const request = new Request<unknown, IncomingRequestCfProperties>(
      "https://notification.test/v1/relay-credentials/00000000-0000-4000-8000-000000000000",
      { method: "DELETE" },
    );
    const response = await worker.fetch(request, invalid, createExecutionContext());
    expect(response.status).toBe(401);
  });
});
