/// Structured logs with predefined fields only (ADR-0013).
package enum Telemetry {
  case httpRequest(requestID: String, status: Int)
  case notificationAccepted(requestID: String, outcome: String)

  package func record() {
    switch self {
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
