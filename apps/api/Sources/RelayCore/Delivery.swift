import CloudflareWorkers

/// A device that may receive notifications.
struct DeliveryDevice {
  let id, ciphertext, fingerprint: String
  let binding: DeviceBinding

  /// Active and verified devices of active installations, for the configured topic.
  static func all(ofAccount accountID: String, _ database: D1Database, _ env: Env) async throws -> [DeliveryDevice] {
    guard let topic = Devices.configuredTopic(env) else { return [] }
    let result = try await database.run(
      """
      SELECT d.id, d.installation_id, d.apns_token_ciphertext, d.token_fingerprint, d.apns_environment
      FROM devices d
      INNER JOIN installations i ON i.id = d.installation_id
      INNER JOIN notification_accounts n ON n.id = i.account_id
      WHERE n.id = ?1 AND n.state = 'active' AND i.revoked_at IS NULL AND d.state = 'active'
        AND d.verified_at IS NOT NULL AND d.topic = ?2
      """, [.text(accountID), .text(topic)])
    var devices: [DeliveryDevice] = []
    for row in result.rows {
      devices.append(
        DeliveryDevice(
          id: try row.required("id"), ciphertext: try row.required("apns_token_ciphertext"),
          fingerprint: try row.required("token_fingerprint"),
          binding: DeviceBinding(
            installationID: try row.required("installation_id"), environment: try row.required("apns_environment"),
            topic: topic)))
    }
    return devices
  }

  /// Disables the device after APNs refused its token, unless it registered again since (ADR-0011).
  func invalidate(before: Int64, _ database: D1Database) async throws {
    try await database.run(
      """
      UPDATE devices SET state = 'invalidated', updated_at = ?7
      WHERE id = ?1 AND token_fingerprint = ?2 AND apns_token_ciphertext = ?3 AND updated_at <= ?4
        AND apns_environment = ?5 AND topic = ?6 AND state = 'active'
      """,
      [
        .text(id),
        .text(fingerprint),
        .text(ciphertext),
        .integer(before),
        .text(binding.environment),
        .text(binding.topic),
        .integer(JavaScript.now()),
      ])
  }
}

enum PushOutcome {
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

/// Who may stop a delayed retry of a push.
enum PushAuthority {
  case relay(credentialID: String)
  case installation(id: String)

  var json: JSON {
    switch self {
    case .relay(let id): ["kind": "relay", "credentialId": .string(id)]
    case .installation(let id): ["kind": "installation", "installationId": .string(id)]
    }
  }
}

/// The TypeScript gateway sends pushes until APNs moves to Swift (`src/swift/relay.ts`, ADR-0017).
struct PushGateway {
  let accountID: String
  let authority: PushAuthority
  let env: Env

  func send(
    _ payload: JSON, eventKey: String, to device: DeliveryDevice, _ token: DeviceToken, timeoutMilliseconds: Int64
  ) async throws -> PushOutcome {
    let push: JSON = [
      "target": [
        "accountId": .string(accountID),
        "authority": authority.json,
        "deviceId": .string(device.id),
        "tokenFingerprint": .string(device.fingerprint),
        "registrationCiphertext": .string(device.ciphertext),
        "apnsToken": .string(token.text),
        "apnsEnvironment": .string(device.binding.environment),
        "topic": .string(device.binding.topic),
      ],
      "notification": ["eventKey": .string(eventKey), "payload": payload],
      "timeout": JSON(timeoutMilliseconds),
    ]
    let request = try Request(method: .post, url: "https://apns.invalid/push", body: Array(push.text.utf8))
    let response = try await env.service("APNS_GATEWAY").fetch(request)
    guard response.status.code == 200, let json = try? JSON.parse(response.text) else {
      throw WorkersError.unexpectedValue("APNS_GATEWAY")
    }
    switch json["kind"]?.string {
    case "sent": return .sent
    case "queued": return .queued
    case "failed": return .failed
    case "not_configured": return .notConfigured
    case "invalid_token":
      guard let before = json["invalidatedBefore"]?.integer else { throw WorkersError.unexpectedValue("APNS_GATEWAY") }
      return .invalidToken(before: before)
    default: throw WorkersError.unexpectedValue("APNS_GATEWAY")
    }
  }
}
