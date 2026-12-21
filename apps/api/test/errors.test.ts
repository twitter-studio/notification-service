import { exports } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { createApp, MAX_BODY_BYTES } from "../src/app";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

describe("Error responses", () => {
  it("returns a 404 problem+json with a server-generated request_id for unknown paths", async () => {
    const response = await exports.default.fetch("https://notification.test/unknown", {
      headers: { "X-Request-Id": "chosen-by-sender" },
    });

    expect(response.status).toBe(404);
    expect(response.headers.get("Content-Type")).toBe("application/problem+json");
    const body = await response.json<Record<string, unknown>>();
    expect(body).toMatchObject({ type: "about:blank", title: "Not Found", status: 404 });
    expect(body.request_id).toMatch(UUID);
    expect(response.headers.get("X-Request-Id")).toBe(body.request_id);
  });

  it("returns problem+json with 400 for malformed JSON and 415 for the wrong media type", async () => {
    for (const [headers, body, status] of [
      [{ "Content-Type": "application/json" }, "{", 400],
      [{ "Content-Type": "text/plain" }, JSON.stringify({ purpose: "enroll" }), 415],
    ] as const) {
      const response = await exports.default.fetch(
        "https://notification.test/v1/enrollments/challenge",
        { method: "POST", headers, body },
      );

      expect(response.status).toBe(status);
      expect(response.headers.get("Content-Type")).toBe("application/problem+json");
      expect(await response.json()).toMatchObject({ status });
    }
  });

  it("prevents intermediary caching of /v1 responses, including oversized body errors", async () => {
    const notFound = await exports.default.fetch("https://notification.test/v1/unknown");
    const tooLarge = await exports.default.fetch(
      "https://notification.test/v1/enrollments/challenge",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ padding: "x".repeat(MAX_BODY_BYTES) }),
      },
    );

    expect(notFound.headers.get("Cache-Control")).toBe("no-store");
    expect(tooLarge.status).toBe(413);
    expect(tooLarge.headers.get("Cache-Control")).toBe("no-store");
  });

  it("returns 500 problem+json for unexpected errors and omits exception messages from responses and logs", async () => {
    const app = createApp();
    app.get("/boom", () => {
      throw new Error("token=secret-value");
    });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});

    const response = await app.request("https://notification.test/boom");
    const text = await response.text();

    expect(response.status).toBe(500);
    expect(response.headers.get("Content-Type")).toBe("application/problem+json");
    expect(JSON.parse(text)).toMatchObject({ title: "Internal Server Error", status: 500 });
    expect(text).not.toContain("secret-value");
    expect(JSON.stringify(log.mock.calls)).not.toContain("secret-value");
    log.mockRestore();
  });
});
