import CloudflareWorkers

enum Notifications {
  private static let maximumClockSkew: Int64 = 5 * 60 * 1000
  /// Accepted events are kept for seven days and removed once a day. An older event could be a replay whose
  /// record is gone.
  private static let maximumAge: Int64 = (7 - 1) * 24 * 60 * 60 * 1000 - maximumClockSkew

  /// `POST /v1/notifications`, from the user's Worker (design §4, ADR-0009).
  static func relay(_ request: Request, _ env: Env, _ context: ExecutionContext, requestID: String) async throws
    -> Response
  {
    let credential = try await RelayCredential.require(request, env, context, requestID: requestID)
    // Count before validating the body, to include malformed ones.
    try await enforceRateLimit(env, "RELAY_RATE_LIMITER", key: "relay:\(credential.accountID)")
    let event = try RelayEvent(request.json())
    guard try isPublicOperationEnabled(env, "PUBLIC_DELIVERY_ENABLED") else { throw Problem.deliveryPaused }
    if let mismatch = event.mismatch { throw mismatch }
    let now = JavaScript.now()
    guard event.occurredAt <= now + maximumClockSkew, event.occurredAt >= now - maximumAge else {
      throw Problem(422, "Unprocessable Content", "The event time is out of range.")
    }

    let log = { (event: String) in Log.text(.error, ["event": .string(event), "request_id": .string(requestID)]) }
    let respond = { (status: String) -> Response in
      Telemetry.notificationAccepted(requestID: requestID, outcome: status).record()
      return .json(["event_id": .string(event.id), "status": .string(status)], 202)
    }
    let intake: Intake
    do {
      intake = try await accept(event, credential, now: now, env)
    } catch let problem as Problem {
      throw problem
    } catch {
      log("relay_accept_failed")
      throw Problem.unavailable
    }
    guard case .deliver(let ledger, let lease, let devices, let keys) = intake else {
      if case .answer(let status) = intake { return respond(status) }
      throw Problem(409, "Conflict", "The event is being processed.", headers: [.retryAfter: "30"])
    }

    let gateway = PushGateway(accountID: credential.accountID, authority: .relay(credentialID: credential.id), env: env)
    let outcomes: JSONObject
    do {
      outcomes = try await deliver(event.payload, eventKey: ledger.eventKey, to: devices, keys, gateway, ledger.database)
    } catch {
      // Remove the record so that a retry is accepted. Devices that already received the event get it
      // again.
      try? await ledger.release(lease: lease)
      log("relay_delivery_failed")
      throw Problem.unavailable
    }
    // The devices have the event now, so answer 202 even if this fails. A 503 would send it again.
    do {
      if try await !ledger.complete(lease: lease) { log("relay_lease_lost") }
    } catch {
      log("relay_complete_failed")
    }
    let isIncomplete = ["unreadable", "failed", "not_configured", "skipped"].contains { outcomes[$0] != nil }
    Log.text(
      isIncomplete ? .error : .log,
      ["event": "relay_delivered", "request_id": .string(requestID), "outcomes": .object(outcomes)])
    return respond("accepted")
  }

  private enum Intake {
    case answer(String)
    case inProgress
    case deliver(EventLedger, lease: String, [DeliveryDevice], DeviceTokenKeys)
  }

  private static func accept(
    _ event: RelayEvent, _ credential: RelayCredential, now: Int64, _ env: Env
  ) async throws -> Intake {
    let database = try env.d1(.main)
    let devices = try await DeliveryDevice.all(ofAccount: credential.accountID, database, env)
    // Without a device, save the writes.
    guard !devices.isEmpty else { return .answer("accepted") }
    let keys = try await DeviceTokenKeys(env)
    let ledger = EventLedger(
      database: database, accountID: credential.accountID,
      eventKey: try await keys.eventKey(accountID: credential.accountID, eventID: event.id))
    // Look before counting, so that retries get the same answer after the daily limit is reached. A
    // stalled event was counted when it was first accepted.
    switch try await ledger.state(now: now) {
    case .done: return .answer("duplicate")
    case .inProgress: return .inProgress
    case .new: try await EventLedger.consumeQuota(accountID: credential.accountID, now: now, database)
    case .stalled: break
    }
    switch try await ledger.begin(now: now) {
    case .done: return .answer("duplicate")
    case .inProgress: return .inProgress
    case .accepted(let lease): return .deliver(ledger, lease: lease, devices, keys)
    }
  }

  /// Returns how many devices had each outcome.
  private static func deliver(
    _ payload: JSON, eventKey: String, to devices: [DeliveryDevice], _ keys: DeviceTokenKeys, _ gateway: PushGateway,
    _ database: D1Database
  ) async throws -> JSONObject {
    var outcomes = JSONObject()
    func count(_ outcome: String) { outcomes[outcome] = JSON((outcomes[outcome]?.integer ?? 0) + 1) }
    // Ends before the lease, so that a request that takes over does not deliver at the same time.
    guard let budget = Int64(try gateway.env.string("SEND_BUDGET_MS")) else {
      throw WorkersError.unexpectedValue("SEND_BUDGET_MS")
    }
    let deadline = JavaScript.now() + budget
    for device in devices {
      let remaining = deadline - JavaScript.now()
      guard remaining > 0 else {
        count("skipped")
        continue
      }
      // For example after a key was removed. The other devices still get the event.
      guard let token = try? await keys.open(device) else {
        count("unreadable")
        continue
      }
      let outcome = try await gateway.send(
        payload, eventKey: eventKey, to: device, token, timeoutMilliseconds: remaining)
      count(outcome.name)
      if case .invalidToken(let before) = outcome { try await device.invalidate(before: before, database) }
    }
    return outcomes
  }

  /// `POST /v1/notifications/test`, a fixed notification to the caller's own device (ADR-0012).
  static func test(_ request: Request, _ env: Env) async throws -> Response {
    let session = try await Session.require(request, env)
    guard try isPublicOperationEnabled(env, "PUBLIC_DELIVERY_ENABLED") else { throw Problem.deliveryPaused }
    try await enforceRateLimit(env, "INSTALLATION_RATE_LIMITER", key: "test-notification:\(session.installationID)")
    let database = try env.d1(.main)
    let devices = try await DeliveryDevice.all(ofAccount: session.accountID, database, env)
    guard let device = devices.first(where: { $0.binding.installationID == session.installationID }) else {
      throw Problem(409, "Conflict", "The device is not ready.")
    }
    try await EventLedger.consumeQuota(accountID: session.accountID, now: JavaScript.now(), database)
    let keys = try await DeviceTokenKeys(env)
    let token = try await keys.open(device)
    let eventKey = try await keys.eventKey(accountID: session.accountID, eventID: JavaScript.randomUUID())
    let gateway = PushGateway(
      accountID: session.accountID, authority: .installation(id: session.installationID), env: env)
    let payload: JSON = [
      "aps": ["alert": ["loc-key": "You have a new notification."], "sound": "default"],
      "event_type": "test",
    ]
    guard
      let outcome = try? await gateway.send(
        payload, eventKey: eventKey, to: device, token, timeoutMilliseconds: 10_000)
    else { throw Problem.unavailable }
    switch outcome {
    case .sent, .queued: return .json(["status": .string(outcome.name)])
    case .invalidToken(let before): try await device.invalidate(before: before, database)
    case .failed, .notConfigured: break
    }
    throw Problem.unavailable
  }
}
