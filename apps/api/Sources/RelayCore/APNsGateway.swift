import CloudflareWorkers

extension Queue.Name {
  static let retries: Self = "APNS_RETRIES"
}

enum APNsGateway {
  /// APNs and the queue drop a notification after this time.
  static let retentionMilliseconds: Int64 = 60 * 60 * 1000

  /// Queues a retry if APNs cannot take the push now.
  static func send(_ push: Push, timeoutMilliseconds: Int64, _ env: Env) async throws -> PushOutcome {
    let job = RetryJob(push, apnsID: JavaScript.randomUUID(), expiresAt: JavaScript.now() + retentionMilliseconds)
    switch await APNsClient.shared(env).deliver(job.request(push.token, timeoutMilliseconds: timeoutMilliseconds)) {
    case .sent: return .sent
    case .failed: return .failed
    case .notConfigured: return .notConfigured
    case .invalidToken(let before): return .invalidToken(before: before)
    case .retry(let base):
      let delay = retryDelay(base: base, attempt: 1)
      try await env.queue(.retries).send(.json(job.json.text), delaySeconds: delay)
      Telemetry.deliveryRetry(stage: "queued", attempt: 1, delaySeconds: delay).record()
      return .queued
    }
  }

  /// Sends the code in the background, without a retry. The app registers again to get another code.
  static func sendVerification(_ push: VerificationPush, _ env: Env) async throws -> Bool {
    let result = await APNsClient.shared(env).deliver(
      APNsRequest(
        token: push.token, environment: push.device.binding.environment, topic: push.device.binding.topic,
        payload: [
          "aps": ["content-available": 1],
          "verification": ["device_id": .string(push.device.id), "code": .string(push.code)],
        ],
        kind: .background, id: JavaScript.randomUUID(),
        expiresAt: JavaScript.now() + Devices.verificationLifetimeMilliseconds, collapseID: nil,
        timeoutMilliseconds: 10_000))
    if case .invalidToken(let before) = result { try await push.device.invalidate(before: before, env.d1(.main)) }
    if case .sent = result { return true }
    return false
  }

  /// Doubles the base for each attempt up to 30 minutes and adds up to 10%. Never shortens the 15 minutes
  /// that Apple requires after a 5xx.
  static func retryDelay(base: Int, attempt: Int) -> Int {
    let delay = min(1800, base << max(0, min(attempt, 8) - 1))
    return delay + Int(Double(delay) * 0.1 * JavaScript.random())
  }
}
