import {
  createExecutionContext,
  createMessageBatch,
  createScheduledController,
  getQueueResult,
  waitOnExecutionContext,
} from "cloudflare:test";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import worker from "../src/d1-maintenance";

afterEach(() => vi.restoreAllMocks());

it("returns only the public health status without any bindings", async () => {
  const response = worker.fetch(new Request("https://notification.test/health"));
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ status: "ok" });
});

it("rejects enrollment without parsing input and assigns a fresh ID to each probe", async () => {
  const info = vi.spyOn(console, "info").mockImplementation(() => {});
  const callerId = crypto.randomUUID();
  const ids = new Set<string>();
  for (const body of ['{"challenge":"","public_key":"","signature":""}', "malformed"]) {
    const request = new Request("https://notification.test/v1/enrollments", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Request-Id": callerId },
      body,
    });
    const response = worker.fetch(request);
    expect(request.bodyUsed).toBe(false);
    expect(response.status).toBe(403);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("Content-Type")).toBe("application/problem+json");
    const id = z.uuid().parse(response.headers.get("X-Request-Id"));
    expect(id).not.toBe(callerId);
    ids.add(id);
    expect(await response.json()).toEqual({
      type: "about:blank",
      title: "Forbidden",
      status: 403,
      detail: "Enrollment is not available.",
      request_id: id,
    });
    expect(info).toHaveBeenCalledWith({
      event: "http_request",
      request_id: id,
      status: 403,
      server_error_count: 0,
      auth_error_count: 1,
      throttled_count: 0,
    });
  }
  expect(ids.size).toBe(2);
  expect(info).toHaveBeenCalledTimes(2);
});

it.each([
  ["POST", "/v1/enrollments/challenge"],
  ["POST", "/v1/sessions"],
  ["GET", "/v1/settings"],
  ["DELETE", "/v1/account"],
  ["POST", "/v1/relay-credentials/rotate"],
  ["DELETE", "/v1/relay-credentials/id"],
  ["PUT", "/v1/devices/id"],
  ["POST", "/v1/devices/id/verification"],
  ["DELETE", "/v1/devices/id"],
  ["POST", "/v1/notifications"],
  ["POST", "/v1/notifications/test"],
  ["GET", "/v1/enrollments"],
  ["POST", "/health"],
  ["HEAD", "/health"],
  ["GET", "/unknown"],
])("returns a retryable 503 for %s %s without bindings", async (method, path) => {
  const response = worker.fetch(new Request(`https://notification.test${path}`, { method }));
  expect(response.status).toBe(503);
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  expect(response.headers.get("Retry-After")).toBe("900");
  expect(response.headers.get("Content-Type")).toBe("application/problem+json");
  expect(await response.json()).toEqual({
    type: "about:blank",
    title: "Service Unavailable",
    status: 503,
    request_id: z.uuid().parse(response.headers.get("X-Request-Id")),
  });
});

it("discards and acknowledges each retry without sending or logging its contents", async () => {
  const info = vi.spyOn(console, "info").mockImplementation(() => {});
  const send = vi.spyOn(globalThis, "fetch");
  const messages = [1, 2].map((attempts) => ({
    id: crypto.randomUUID(),
    timestamp: new Date(),
    attempts,
    body: { marker: "private-canary" },
  }));
  const batch = createMessageBatch("notification-apns-retries", messages);
  worker.queue(batch);
  const result = await getQueueResult(batch, createExecutionContext());
  expect(result.explicitAcks).toEqual(messages.map(({ id }) => id));
  expect(result.retryBatch.retry).toBe(false);
  expect(result.retryMessages).toEqual([]);
  expect(send).not.toHaveBeenCalled();
  expect(info.mock.calls).toEqual(
    messages.map(() => [{ event: "delivery_discarded", reason: "operations_paused" }]),
  );
});

it("skips every D1 cleanup while retaining the five-minute queue heartbeat", async () => {
  const info = vi.spyOn(console, "info").mockImplementation(() => {});
  const metrics = vi.fn(async () => ({ backlogCount: 0, backlogBytes: 0 }));
  const run = async (cron: string, minute: number) => {
    const ctx = createExecutionContext();
    const scheduledTime = Date.UTC(2026, 11, 21, 18, minute);
    worker.scheduled(
      createScheduledController({ cron, scheduledTime }),
      { APNS_RETRIES: { metrics } },
      ctx,
    );
    await waitOnExecutionContext(ctx);
  };
  for (const minute of [17, 27, 37, 47]) await run("17,27,37,47 18 * * *", minute);
  expect(info).not.toHaveBeenCalled();
  expect(metrics).not.toHaveBeenCalled();
  await run("*/5 * * * *", 50);
  expect(metrics).toHaveBeenCalledTimes(1);
  expect(info).toHaveBeenCalledWith({
    event: "queue_state",
    backlog_count: 0,
    backlog_bytes: 0,
    backlog_present: 0,
    oldest_age_seconds: 0,
  });
});
