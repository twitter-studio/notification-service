# ADR-0013: Aggregate notification logs and alert rules

Status: Accepted / 2026-11-04

Note (2026-12-24): The relay moved to Swift ([ADR-0017](0017-swift-wasm.md)) and writes these log entries in `apps/api/Sources/RelayCore/Telemetry.swift`. `src/telemetry.ts` remains for the maintenance entry point. The isolated configuration for live fault tests was removed with the TypeScript gateway that it ran. `src/monitoring.ts` is unchanged.

## Context

QA-001 collected physical-device evidence for normal delivery, the queue path and notification taps. We still needed aggregate records of retries, discards and HTTP errors without identifiers or bodies, plus rules for triggering alerts. External exceptions may contain secrets in both `message` and `name`.

## Decision

- Restrict fields and values with per-event schemas in `src/telemetry.ts`. Strip extra fields and skip logging malformed events without blocking delivery.
- Pass objects to `console.info` so Workers Logs can treat them as structured fields. Keep existing fixed error logs alongside them.
- `http_request` includes only the server-generated `request_id` and HTTP `status`. Omit the request URL, path, query, headers, body and IP.
- `notification_accepted` includes `request_id` and `accepted` or `duplicate`. This measures relay acceptance separately from APNs delivery. Even events without destinations may be accepted.
- `apns_response` includes only HTTP status and alert or background. APNs 200 indicates acceptance and cannot establish on-device display.
- `device_check_response` includes only the HTTP status from Apple's DeviceCheck service.
- `delivery_retry` includes only initial enqueue or consumer rescheduling, consumer attempt number and delay in seconds.
- `delivery_discarded` uses fixed reasons to distinguish exhausted attempts, malformed data, expiration, lost authorization and a mismatch after device disabling or update.
- Exclude account, installation, device, notification and APNs IDs, fingerprints, tokens, ciphertext, signing keys, JWTs, verification codes, external response bodies and exception values from new aggregates. Remove existing logs of exception names and account IDs on cleanup failures too.
- Set `redact_query_string = true` to remove queries from platform-recorded URLs. Keep invocation logs and traces disabled. Application tests cannot establish the safety of metadata added by the platform. Check it separately in the live environment. Never rely on automatic authentication header redaction.

## Alert rules

`src/monitoring.ts` validates a complete five-minute aggregate. Missing or extra fields, negative counts and subtotals inconsistent with the total are `invalid`. Never replace a retrieval failure with zero. Aggregate data and raw logs are distinct inputs. Never pass raw logs to the CLI.

| Condition                     | Initial threshold                                 |
| ----------------------------- | ------------------------------------------------- |
| APNs 403 or exhausted retries | At least 1                                        |
| HTTP 5xx                      | At least 5 and at least 5%                        |
| HTTP 401 and 403              | At least 20 combined and at least 10%             |
| HTTP 429                      | At least 10 and at least 20%                      |
| APNs 5xx                      | At least 5 and at least 5%                        |
| APNs 429                      | At least 5 and at least 10%                       |
| Stalled queue                 | Count or bytes > 0 and oldest age >= 3300 seconds |

Set the queue threshold above the normal maximum, including the initial 990-second and subsequent 1980-second delays for 5xx and network waits. The production monitors use the original sandbox thresholds. They provide no SLO for notification volume. Tune them based on operational observations.

`pnpm --filter @notification-service/api check-alerts <aggregate.json>` exits with 0 for healthy, 2 for an alert and 1 for invalid input or a read failure. It prints only fixed alert names. It performs no scheduled polling, Cloudflare Monitors registration or email or other delivery. Verify live data retrieval, scheduled evaluation and receipt by the destination separately as operational acceptance gates.

## Alternatives considered

- **Save all requests and exceptions, then redact them.** Secrets would already have been stored.
- **Aggregate by account ID or token fingerprint.** Totals suffice to detect delivery anomalies. Additional identifiers in operator logs are unnecessary.
- **Shorten APNs retry delays for experiments.** This would fail to test Apple's 5xx wait requirement or real operating conditions.
- **Expose a fault injection endpoint on the operator's Worker.** Tests would mix with real devices and database-backed delivery. Use an isolated configuration for live fault tests.

## References

- [Workers Logs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/) covers logging objects and disabling invocation logs.
- [Monitors](https://developers.cloudflare.com/notifications/monitors/) covers scheduled queries, detection and notification.
- [Telemetry query API](https://developers.cloudflare.com/api/resources/workers/subresources/observability/subresources/telemetry/methods/query/) currently requires Workers Observability Write.

## Live metadata (2026-11-04)

The aggregate API in the live environment returned 200 with a dedicated observability token. Metadata for two existing application logs contained HTTP method, URL and path, with no headers. Restricting app logs may leave platform URLs intact, so explicitly configure query redaction. Paths may still remain. Retain the API contract forbidding credentials in URLs. We cannot claim complete anonymization of arbitrary paths.

## SQL monitoring implementation

Due to [limitation #35](https://github.com/twitter-studio/notification-service/issues/35), SQL aggregating a status JSON attribute inside CASE or countIf returned 422. Derive 0/1 values for `server_error_count`, `auth_error_count` and `throttled_count` from validated statuses and use direct SUM and COUNT to apply the same count and percentage thresholds. Ignore incoming counter values.

The relay calls `metrics()` every five minutes and records queue count, bytes, backlog presence and oldest wait in seconds in `queue_state`. On retrieval failure or missing oldest timestamp, emit the fixed `queue_metrics_unavailable` event. Never report a healthy empty queue on failure. The five-minute Cron runs 288 times per day. Include the additional requests, CPU and logs in cost checks before expanding invitations.

On 2026-12-21 the owner retired the sandbox definitions. The [four production relay templates](../../ops/notification-monitors.json) target `notification-service-production` and use placeholders for the account and recipient. See the [recovery procedure](../../ops/README.md) for all five monitors including the separate user Worker. In addition to the 8 base conditions, alert on a single queue observation failure or 10 minutes without a queue heartbeat. The live account allowed only 5 custom monitors, so preserve all conditions in 4 groups covering critical failures, HTTP rates, APNs rates and missing heartbeats. Evaluate every 5 minutes and repeat notifications hourly. The live account's `logs.workersLogs` accepted a disabled five-minute policy. This result does not change the separate 10-minute minimum in Log Explorer.

In addition to Workers Observability Edit, the owner approved and added Account Analytics Read and Notifications Edit to the API token permissions. Continue reading secrets only from protected files on the Mac. Keep email destinations and credentials out of the definitions. Verify scheduled evaluation and actual delivery before declaring alerting operational.

## Use both approximate counts and bytes

A real isolated queue with pending retry data reported count 0, bytes 559 and an oldest timestamp. A later read returned count 1. The distributed API gives best-effort estimates, so a zero count alone must never reset age to zero (#39). Keep the observed count and bytes unchanged. If either is positive, compute age from the oldest timestamp. Report metrics as unavailable if that timestamp is unknown. Both the CLI and scheduled monitoring check both values. Add no identifiers or content.

Adding JSON OR conditions to SQL produced 422 `recursion limit exceeded`. Shallow OR conditions returned 200, addition of JSON values returned 422 and a single precomputed numeric attribute returned 200. Derive a 0/1 `backlog_present` from validated count and bytes for native monitors to compare. Ignore any caller-supplied `backlog_present`. Preserve measured count and bytes.

On App Attest assertion rejection, log only a fixed processing stage (decode / authenticator / counter / signature_format / signature_check). Omit signatures, key IDs, receipts, inputs and exceptions.
