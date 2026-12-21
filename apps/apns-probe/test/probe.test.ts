import { describe, expect, it, vi } from "vitest";
import { createProbe } from "../src/app";

const token = "01".repeat(32);
const config = () => ({
  APNS_PROVIDER_TOKEN: "test.provider.token",
  PROBE_AUTH_TOKEN: "a".repeat(43),
  PROBE_EXPIRES_AT: new Date(Date.now() + 600_000).toISOString(),
});
const request = (
  body = JSON.stringify({ device_token: token }),
  auth = `Bearer ${"a".repeat(43)}`,
) => ({
  method: "POST",
  headers: { Authorization: auth, "Content-Type": "application/json" },
  body,
});

describe("Sandbox APNs delivery probe", () => {
  it("fixes the destination, topic, and payload and leaves device delivery and HTTP version unconfirmed even on 200", async () => {
    const id = crypto.randomUUID();
    const send = vi.fn<typeof fetch>(
      async () => new Response(null, { status: 200, headers: { "apns-id": id } }),
    );
    const response = await createProbe(send).request(
      "https://probe.test/probe",
      request(),
      config(),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0]?.[0]).toBe(`https://api.sandbox.push.apple.com/3/device/${token}`);
    expect(send.mock.calls[0]?.[1]).toMatchObject({
      redirect: "manual",
      headers: {
        "apns-topic": "com.twitter-studio.Tweetbox",
        "apns-push-type": "alert",
        "apns-expiration": "0",
      },
    });
    expect(await response.json()).toMatchObject({
      kind: "apns_response",
      status: 200,
      apns_id: id,
      reason: null,
      http_protocol: "not_exposed",
      cpu_ms: null,
    });
  });

  it.each(["", "Bearer wrong", `Bearer ${"b".repeat(43)}`])(
    "skips APNs for unauthenticated requests",
    async (authorization) => {
      const send = vi.fn<typeof fetch>();
      const response = await createProbe(send).request(
        "https://probe.test/probe",
        request(undefined, authorization),
        config(),
      );
      expect(response.status).toBe(401);
      expect(send).not.toHaveBeenCalled();
    },
  );

  it.each([-1, 16 * 60_000])(
    "skips sends for expired or excessive probe windows",
    async (remaining) => {
      const send = vi.fn<typeof fetch>();
      const response = await createProbe(send).request("https://probe.test/probe", request(), {
        ...config(),
        PROBE_EXPIRES_AT: new Date(Date.now() + remaining).toISOString(),
      });
      expect(response.status).toBe(401);
      expect(send).not.toHaveBeenCalled();
    },
  );

  it.each([
    "{}",
    "{",
    JSON.stringify({ device_token: "bad-token" }),
    JSON.stringify({ device_token: token, topic: "another-app" }),
  ])("rejects malformed bodies and arbitrary destinations", async (body) => {
    const send = vi.fn<typeof fetch>();
    const response = await createProbe(send).request(
      "https://probe.test/probe",
      request(body),
      config(),
    );
    expect([400, 422]).toContain(response.status);
    expect(send).not.toHaveBeenCalled();
  });

  it("skips sending if the body exceeds the limit", async () => {
    const send = vi.fn<typeof fetch>();
    const response = await createProbe(send).request(
      "https://probe.test/probe",
      request(" ".repeat(513)),
      config(),
    );
    expect(response.status).toBe(413);
    expect(send).not.toHaveBeenCalled();
  });

  it("avoids leaking secrets or retrying redirects and unknown APNs errors", async () => {
    const send = vi.fn<typeof fetch>(
      async () =>
        new Response(JSON.stringify({ reason: `private-${token}` }), {
          status: 302,
          headers: { location: "https://another.test", "apns-id": `private-${token}` },
        }),
    );
    const response = await createProbe(send).request(
      "https://probe.test/probe",
      request(),
      config(),
    );
    const text = await response.text();
    expect(text).not.toContain(token);
    expect(text).not.toContain("private-");
    expect(JSON.parse(text)).toMatchObject({
      kind: "apns_response",
      status: 302,
      reason: "other",
      apns_id: null,
    });
    expect(send).toHaveBeenCalledOnce();
  });

  it("keeps tokens and JWTs from fetch exceptions out of responses", async () => {
    const send = vi.fn<typeof fetch>(async () => {
      throw new Error(`${token}:test.provider.token`);
    });
    const response = await createProbe(send).request(
      "https://probe.test/probe",
      request(),
      config(),
    );
    const text = await response.text();
    expect(text).not.toContain(token);
    expect(text).not.toContain("test.provider.token");
    expect(JSON.parse(text)).toMatchObject({ kind: "transport_error" });
    expect(send).toHaveBeenCalledOnce();
  });
});
