package import CloudflareWorkers

/// Delayed retries of pushes (ADR-0011).
package enum RetryQueue {
  private static let maximumAttempts = 2

  private enum Result {
    case discard(reason: String)
    case delivered(APNsResult)
  }

  package static func consume(_ batch: MessageBatch, _ env: Env) async throws {
    do {
      guard try isPublicOperationEnabled(env, "PUBLIC_DELIVERY_ENABLED") else {
        for message in batch.messages {
          Telemetry.deliveryDiscarded(reason: "operations_paused").record()
          try message.acknowledge()
        }
        return
      }
      for message in batch.messages { try await consume(message, env) }
    } catch {
      Log.text(.error, ["event": "apns_queue_configuration_invalid"])
      for message in batch.messages {
        if message.attempts < maximumAttempts {
          try message.retry(delaySeconds: 900)
        } else {
          try message.acknowledge()
        }
      }
    }
  }

  private static func consume(_ message: Message, _ env: Env) async throws {
    let result: APNsResult
    do {
      switch try await retry(message, env) {
      case .discard(let reason):
        Telemetry.deliveryDiscarded(reason: reason).record()
        if reason == "invalid_job" { Log.text(.error, ["event": "apns_retry_invalid_job"]) }
        return try message.acknowledge()
      case .delivered(let value): result = value
      }
    } catch {
      // For example D1 is unavailable or a key setting is wrong.
      result = .retry(delaySeconds: 900)
    }
    let outcome: String
    switch result {
    case .retry(let base) where message.attempts < maximumAttempts:
      let attempt = message.attempts + 1
      let delay = APNsGateway.retryDelay(base: base, attempt: attempt)
      try message.retry(delaySeconds: delay)
      Telemetry.deliveryRetry(stage: "requeued", attempt: attempt, delaySeconds: delay).record()
      return
    case .sent, .invalidToken: return try message.acknowledge()
    case .retry: outcome = "retry"
    case .failed: outcome = "failed"
    case .notConfigured: outcome = "not_configured"
    }
    Log.text(.error, ["event": "apns_delivery_exhausted", "outcome": .string(outcome)])
    try message.acknowledge()
  }

  /// Checks everything again, because the user may have revoked, paused, or replaced something since.
  private static func retry(_ message: Message, _ env: Env) async throws -> Result {
    guard message.attempts <= maximumAttempts else { return .discard(reason: "attempt_limit") }
    guard case .json(let text) = message.content, let json = try? JSON.parse(text), let job = RetryJob(json) else {
      return .discard(reason: "invalid_job")
    }
    let now = JavaScript.now()
    guard job.expiresAt > now, job.expiresAt <= now + APNsGateway.retentionMilliseconds else {
      return .discard(reason: "expired")
    }
    let database = try env.d1(.main)
    switch job.authority {
    case .relay(let id):
      guard try await RelayCredential.isActive(id, accountID: job.accountID, now: now, database) else {
        return .discard(reason: "unauthorized")
      }
    case .installation(let id):
      guard try await Installations(database: database).active(id)?.accountID == job.accountID else {
        return .discard(reason: "unauthorized")
      }
    }
    let devices = try await DeliveryDevice.all(ofAccount: job.accountID, database, env)
    let device = devices.first { device in
      if case .installation(let id) = job.authority, device.binding.installationID != id { return false }
      return device.id == job.deviceID && device.fingerprint == job.fingerprint
        && device.binding.environment == job.environment && device.binding.topic == job.topic
    }
    guard let device else { return .discard(reason: "inactive_device") }
    let token = try await DeviceTokenKeys(env).open(device)
    let result = await APNsClient.shared(env).deliver(job.request(token, timeoutMilliseconds: 10_000))
    if case .invalidToken(let before) = result { try await device.invalidate(before: before, database) }
    return .delivered(result)
  }
}
