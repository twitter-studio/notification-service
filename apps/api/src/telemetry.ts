import { z } from "zod";

const Telemetry = z.discriminatedUnion("event", [
  z.object({
    event: z.literal("app_attest_assertion_rejected"),
    stage: z.enum(["decode", "authenticator", "counter", "signature_format", "signature_check"]),
  }),
  z.object({
    event: z.literal("http_request"),
    request_id: z.uuid(),
    status: z.int().min(100).max(599),
  }),
  z.object({
    event: z.literal("notification_accepted"),
    request_id: z.uuid(),
    outcome: z.enum(["accepted", "duplicate"]),
  }),
  z.object({
    event: z.literal("apns_response"),
    status: z.int().min(100).max(599),
    push_type: z.enum(["alert", "background"]),
  }),
  z.object({
    event: z.literal("delivery_retry"),
    stage: z.enum(["queued", "requeued"]),
    attempt: z.int().min(1).max(2),
    delay_seconds: z.int().min(60).max(1980),
  }),
  z.object({
    event: z.literal("queue_state"),
    backlog_count: z.int().nonnegative(),
    backlog_bytes: z.int().nonnegative(),
    oldest_age_seconds: z.int().nonnegative(),
  }),
  z.object({
    event: z.literal("delivery_discarded"),
    reason: z.enum([
      "attempt_limit",
      "invalid_job",
      "expired",
      "unauthorized",
      "inactive_device",
      "operations_paused",
    ]),
  }),
]);

/**
 * Drop undeclared fields before logging untrusted input. Discard invalid log entries without
 * interrupting delivery (ADR-0013).
 */
export function recordTelemetry(event: z.input<typeof Telemetry>): void {
  const parsed = Telemetry.safeParse(event);
  if (!parsed.success) return;
  const data = parsed.data;
  // Log an object so Workers Logs can aggregate event and status directly.
  if (data.event === "http_request" || data.event === "apns_response") {
    // The SQL API rejects conditional aggregates on JSON fields. Record only counts derived from
    // status (#35).
    console.info({
      ...data,
      server_error_count: Number(data.status >= 500),
      auth_error_count: Number(
        data.status === 403 || (data.event === "http_request" && data.status === 401),
      ),
      throttled_count: Number(data.status === 429),
    });
  } else if (data.event === "queue_state") {
    // Complex JSON conditions hit SQL recursion limits. Derive a single result from two validated
    // values (#39).
    console.info({
      ...data,
      backlog_present: Number(data.backlog_count > 0 || data.backlog_bytes > 0),
    });
  } else console.info(data);
}
