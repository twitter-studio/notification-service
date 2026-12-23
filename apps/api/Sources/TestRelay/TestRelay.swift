@_spi(Testing) import AppAttest
import CloudflareWorkers
import RelayCore

/// The relay with a gateway that the tests provide as the binding `APNS_GATEWAY`, and with the App Attest roots
/// in the setting `APP_ATTEST_ROOTS`. It is never deployed.
@main
struct TestRelay: Worker {
  func maximumBodySize(for request: HTTPRequest) -> Int? { App.maximumBodySize(for: request) }

  func responseToOversizedBody(for request: HTTPRequest) -> Response { App.responseToOversizedBody(for: request) }

  func responseToUnreadableBody(for request: HTTPRequest, error: WorkersError) -> Response {
    App.responseToUnreadableBody(for: request)
  }

  func fetch(_ request: Request, env: Env, context: ExecutionContext) async throws -> Response {
    await App.handle(request, env, context, gateway, verifier)
  }
}

/// Trusts Apple's roots if the test gives none.
private var verifier: AppAttestVerifier {
  AppAttestVerifier { policy, env in
    guard let text = try? env.string("APP_ATTEST_ROOTS") else { return try AppAttestVerifier.apple.appAttest(policy, env) }
    let roots = try JSON.parse(text)
    guard let attestation = roots["attestation"]?.string.flatMap(Base64URL.decode),
      let receipt = roots["receipt"]?.string.flatMap(Base64URL.decode)
    else { throw WorkersError.unexpectedValue("APP_ATTEST_ROOTS") }
    return AppAttest(
      appID: policy.appID, environment: policy.appAttestEnvironment, cryptography: HostCryptography(),
      trustAnchors: TrustAnchors(attestation: attestation, receipt: receipt))
  }
}

private var gateway: PushGateway {
  PushGateway(
    deliveryMilliseconds: { env in (try? env.string("SEND_BUDGET_MS")).flatMap { Int64($0) } ?? 60_000 },
    send: { push, timeout, env in
      var target = fields(of: push.device, push.token)
      target["accountId"] = .string(push.accountID)
      target["authority"] = push.authority.json
      let json = try await ask(
        env, "push",
        [
          "target": target,
          "notification": ["eventKey": .string(push.eventKey), "payload": push.payload],
          "timeout": JSON(timeout),
        ])
      switch json["kind"]?.string {
      case "sent": return .sent
      case "queued": return .queued
      case "failed": return .failed
      case "not_configured": return .notConfigured
      case "invalid_token": return .invalidToken(before: json["invalidatedBefore"]?.integer ?? 0)
      default: throw WorkersError.unexpectedValue("APNS_GATEWAY")
      }
    },
    sendVerification: { push, env in
      var json = fields(of: push.device, push.token)
      json["code"] = .string(push.code)
      return try await ask(env, "verification", json).bool == true
    })
}

private func fields(of device: DeliveryDevice, _ token: DeviceToken) -> JSON {
  [
    "deviceId": .string(device.id),
    "tokenFingerprint": .string(device.fingerprint),
    "registrationCiphertext": .string(device.ciphertext),
    "apnsToken": .string(token.text),
    "apnsEnvironment": .string(device.binding.environment),
    "topic": .string(device.binding.topic),
  ]
}

private func ask(_ env: Env, _ path: String, _ body: JSON) async throws -> JSON {
  let request = try Request(method: .post, url: "https://apns.invalid/\(path)", body: Array(body.text.utf8))
  let response = try await env.service("APNS_GATEWAY").fetch(request)
  guard response.status.code == 200 else { throw WorkersError.unexpectedValue("APNS_GATEWAY") }
  return try JSON.parse(response.text)
}
