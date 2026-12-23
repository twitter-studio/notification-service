package import CloudflareWorkers

/// A notification for one device.
package struct Push {
  package let accountID: String
  package let authority: PushAuthority
  package let device: DeliveryDevice
  package let token: DeviceToken
  /// Identifies the event to APNs, which shows only the last notification with the same key.
  package let eventKey: String
  package let payload: JSON
}

/// The code that proves who holds a token. Never log it.
package struct VerificationPush {
  package let device: DeliveryDevice
  package let token: DeviceToken
  package let code: String
}

/// Who may stop a delayed retry of a push.
package enum PushAuthority {
  case relay(credentialID: String)
  case installation(id: String)

  package var json: JSON {
    switch self {
    case .relay(let id): ["kind": "relay", "credentialId": .string(id)]
    case .installation(let id): ["kind": "installation", "installationId": .string(id)]
    }
  }
}

package enum PushOutcome {
  case sent, queued, failed, notConfigured
  case invalidToken(before: Int64)

  var name: String {
    switch self {
    case .sent: "sent"
    case .queued: "queued"
    case .failed: "failed"
    case .notConfigured: "not_configured"
    case .invalidToken: "invalid_token"
    }
  }
}

/// Sends pushes. `TestRelay` replaces it, so that tests can decide what happens to a push.
package struct PushGateway {
  /// The time to deliver one event to all devices. Ends before the lease of the event, so that a request
  /// that takes over does not deliver at the same time.
  package let deliveryMilliseconds: (Env) -> Int64
  package let send: (Push, _ timeoutMilliseconds: Int64, Env) async throws -> PushOutcome
  package let sendVerification: (VerificationPush, Env) async throws -> Bool

  package init(
    deliveryMilliseconds: @escaping (Env) -> Int64,
    send: @escaping (Push, _ timeoutMilliseconds: Int64, Env) async throws -> PushOutcome,
    sendVerification: @escaping (VerificationPush, Env) async throws -> Bool
  ) {
    self.deliveryMilliseconds = deliveryMilliseconds
    self.send = send
    self.sendVerification = sendVerification
  }

  package static var live: PushGateway {
    PushGateway(
      deliveryMilliseconds: { _ in 60_000 },
      send: { push, timeout, env in try await APNsGateway.send(push, timeoutMilliseconds: timeout, env) },
      sendVerification: { push, env in try await APNsGateway.sendVerification(push, env) })
  }
}
