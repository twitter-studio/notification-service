import { Context } from "hono";
import { problem } from "./problem";
import { recordQueueMetrics } from "./queue-metrics";
import { recordTelemetry } from "./telemetry";

function maintenanceResponse(request: Request, requestId: string) {
  const c = new Context(request);
  c.set("requestId", requestId);
  c.header("X-Request-Id", requestId);
  c.header("Cache-Control", "no-store");
  const path = new URL(request.url).pathname;
  if (request.method === "GET" && path === "/health") return c.json({ status: "ok" });
  if (request.method === "POST" && path === "/v1/enrollments")
    return problem(c, 403, "Forbidden", "Enrollment is not available.");
  return problem(c, 503, "Service Unavailable", undefined, { "Retry-After": "900" });
}

export default {
  fetch(request: Request) {
    const requestId = crypto.randomUUID();
    const response = maintenanceResponse(request, requestId);
    recordTelemetry({ event: "http_request", request_id: requestId, status: response.status });
    return response;
  },
  queue(batch) {
    for (const message of batch.messages) {
      recordTelemetry({ event: "delivery_discarded", reason: "operations_paused" });
      message.ack();
    }
  },
  scheduled(controller, env, ctx) {
    if (controller.cron === "*/5 * * * *")
      ctx.waitUntil(recordQueueMetrics(env.APNS_RETRIES, controller.scheduledTime));
  },
} satisfies ExportedHandler<{ APNS_RETRIES: Pick<Queue, "metrics"> }>;
