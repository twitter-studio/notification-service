/// Structured logs with predefined fields only (ADR-0013).
package enum Telemetry {
  case attestationRejected(stage: String)
  case assertionRejected(stage: String)
  case deviceCheckResponse(status: Int)
  case httpRequest(requestID: String, status: Int)
  case notificationAccepted(requestID: String, outcome: String)
  case apnsResponse(status: Int, kind: String)
  case deliveryRetry(stage: String, attempt: Int, delaySeconds: Int)
  case deliveryDiscarded(reason: String)
  case queueState(count: Int64, bytes: Int64, oldestAgeSeconds: Int64)

  package func record() {
    switch self {
    case .attestationRejected(let stage):
      Log.object(.info, ["event": "app_attest_attestation_rejected", "stage": .string(stage)])
    case .assertionRejected(let stage):
      Log.object(.info, ["event": "app_attest_assertion_rejected", "stage": .string(stage)])
    case .deviceCheckResponse(let status):
      Log.object(.info, ["event": "device_check_response", "status": JSON(status)])
    case .apnsResponse(let status, let kind):
      Log.object(
        .info,
        [
          "event": "apns_response",
          "status": JSON(status),
          "push_type": .string(kind),
          "server_error_count": status >= 500 ? 1 : 0,
          "auth_error_count": status == 403 ? 1 : 0,
          "throttled_count": status == 429 ? 1 : 0,
        ])
    case .deliveryRetry(let stage, let attempt, let delaySeconds):
      Log.object(
        .info,
        [
          "event": "delivery_retry",
          "stage": .string(stage),
          "attempt": JSON(attempt),
          "delay_seconds": JSON(delaySeconds),
        ])
    case .deliveryDiscarded(let reason):
      Log.object(.info, ["event": "delivery_discarded", "reason": .string(reason)])
    case .queueState(let count, let bytes, let oldestAgeSeconds):
      Log.object(
        .info,
        [
          "event": "queue_state",
          "backlog_count": JSON(count),
          "backlog_bytes": JSON(bytes),
          "oldest_age_seconds": JSON(oldestAgeSeconds),
          "backlog_present": count > 0 || bytes > 0 ? 1 : 0,
        ])
    case .httpRequest(let requestID, let status):
      // The SQL API rejects conditional aggregates on JSON fields. Record only counts derived from
      // status (#35).
      Log.object(
        .info,
        [
          "event": "http_request",
          "request_id": .string(requestID),
          "status": JSON(status),
          "server_error_count": status >= 500 ? 1 : 0,
          "auth_error_count": status == 401 || status == 403 ? 1 : 0,
          "throttled_count": status == 429 ? 1 : 0,
        ])
    case .notificationAccepted(let requestID, let outcome):
      Log.object(
        .info,
        ["event": "notification_accepted", "request_id": .string(requestID), "outcome": .string(outcome)])
    }
  }
}
