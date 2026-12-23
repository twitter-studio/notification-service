/// Structured logs with predefined fields only (ADR-0013).
package enum Telemetry {
  case httpRequest(requestID: String, status: Int)
  case notificationAccepted(requestID: String, outcome: String)
  case apnsResponse(status: Int, kind: String)
  case deliveryRetry(stage: String, attempt: Int, delaySeconds: Int)
  case deliveryDiscarded(reason: String)

  package func record() {
    switch self {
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
