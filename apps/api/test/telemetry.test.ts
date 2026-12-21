import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app";
import { recordTelemetry } from "../src/telemetry";

const CANARY = "private-canary-do-not-log";

afterEach(() => vi.restoreAllMocks());

describe("Monitoring without secrets", () => {
  it("records only a predefined stage for App Attest rejections", () => {
    const logs = vi.spyOn(console, "info").mockImplementation(() => {});
    const event = {
      event: "app_attest_assertion_rejected" as const,
      stage: "signature_check" as const,
      signature: CANARY,
      key_id: CANARY,
      receipt: CANARY,
    };
    recordTelemetry(event);
    expect(logs.mock.calls).toEqual([
      [
        {
          event: "app_attest_assertion_rejected",
          stage: "signature_check",
        },
      ],
    ]);
    expect(JSON.stringify(logs.mock.calls)).not.toContain(CANARY);
  });
  it.each([200, 401, 403, 429, 503])(
    "counts HTTP %s once using the server's request ID",
    async (status) => {
      const logs = vi.spyOn(console, "info").mockImplementation(() => {});
      const app = createApp();
      app.all("/test/:id", () => new Response("ok", { status }));
      const response = await app.request(
        `https://notification.test/test/${CANARY}?secret=${CANARY}`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${CANARY}`,
            "X-Request-Id": CANARY,
            "X-Private": CANARY,
          },
          body: CANARY,
        },
      );
      expect(response.status).toBe(status);
      expect(logs.mock.calls).toEqual([
        [
          {
            event: "http_request",
            request_id: response.headers.get("X-Request-Id"),
            status,
            server_error_count: Number(status >= 500),
            auth_error_count: Number(status === 401 || status === 403),
            throttled_count: Number(status === 429),
          },
        ],
      ]);
      expect(JSON.stringify(logs.mock.calls)).not.toContain(CANARY);
    },
  );

  it.each([200, 401, 403, 429, 499, 500, 599])(
    "derives APNs %s counters solely from status",
    (status) => {
      const logs = vi.spyOn(console, "info").mockImplementation(() => {});
      recordTelemetry({ event: "apns_response", status, push_type: "alert" });
      expect(logs.mock.calls).toEqual([
        [
          {
            event: "apns_response",
            status,
            push_type: "alert",
            server_error_count: Number(status >= 500),
            auth_error_count: Number(status === 403),
            throttled_count: Number(status === 429),
          },
        ],
      ]);
    },
  );

  it("determines queue backlog from count and bytes, ignoring supplied counters", () => {
    const logs = vi.spyOn(console, "info").mockImplementation(() => {});
    Reflect.apply(recordTelemetry, undefined, [
      {
        event: "queue_state",
        backlog_count: 0,
        backlog_bytes: 559,
        oldest_age_seconds: 3300,
        backlog_present: 0,
        token: CANARY,
      },
    ]);
    expect(logs.mock.calls).toEqual([
      [
        {
          event: "queue_state",
          backlog_count: 0,
          backlog_bytes: 559,
          oldest_age_seconds: 3300,
          backlog_present: 1,
        },
      ],
    ]);
    expect(JSON.stringify(logs.mock.calls)).not.toContain(CANARY);
  });

  it("drops undeclared values and invalid logs even for untyped calls", () => {
    const logs = vi.spyOn(console, "info").mockImplementation(() => {});
    Reflect.apply(recordTelemetry, undefined, [
      {
        event: "apns_response",
        status: 403,
        push_type: "alert",
        token: CANARY,
        body: CANARY,
        auth_error_count: 999,
      },
    ]);
    Reflect.apply(recordTelemetry, undefined, [
      { event: "http_request", request_id: CANARY, status: 500 },
    ]);
    expect(logs.mock.calls).toEqual([
      [
        {
          event: "apns_response",
          status: 403,
          push_type: "alert",
          server_error_count: 0,
          auth_error_count: 1,
          throttled_count: 0,
        },
      ],
    ]);
    expect(JSON.stringify(logs.mock.calls)).not.toContain(CANARY);
  });

  it("excludes exception names, messages, and causes from 500 responses and logs", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const logs = vi.spyOn(console, "info").mockImplementation(() => {});
    const app = createApp();
    app.get("/failure", () => {
      const error = new Error(CANARY, { cause: { secret: CANARY } });
      error.name = CANARY;
      throw error;
    });
    const response = await app.request("https://notification.test/failure");
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain(CANARY);
    expect(JSON.stringify([...errors.mock.calls, ...logs.mock.calls])).not.toContain(CANARY);
    expect(logs.mock.calls).toContainEqual([
      {
        event: "http_request",
        request_id: response.headers.get("X-Request-Id"),
        status: 500,
        server_error_count: 1,
        auth_error_count: 0,
        throttled_count: 0,
      },
    ]);
  });
});
