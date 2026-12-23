import CloudflareWorkers
import WebCrypto

enum APNsResult {
  case sent, failed, notConfigured
  case invalidToken(before: Int64)
  case retry(delaySeconds: Int)
}

struct APNsRequest {
  enum Kind: String {
    case alert, background
  }

  let token: DeviceToken
  let environment, topic: String
  let payload: JSON
  let kind: Kind
  let id: String
  let expiresAt: Int64
  let collapseID: String?
  let timeoutMilliseconds: Int64
}

/// Sends to APNs with the keys in `APNS_PROVIDER_KEYS` (ADR-0011). One instance serves the whole isolate,
/// because APNs refuses JWTs that change too often.
final class APNsClient {
  private struct SigningKey {
    let environment, topic, keyID, teamID, pem: String
    var key: ECDSA<P256, SHA256>.PrivateKey?
    var token: (issuedAt: Int64, value: String)?
  }

  private static let refreshMilliseconds: Int64 = 50 * 60 * 1000
  private static let maximumTimeout: Int64 = 10_000

  /// Workers run Wasm on one thread.
  private nonisolated(unsafe) static var current: APNsClient?

  static func shared(_ env: Env) -> APNsClient {
    let configuration = (try? env.string("APNS_PROVIDER_KEYS")) ?? ""
    if let current, current.configuration.utf8.elementsEqual(configuration.utf8) { return current }
    let client = APNsClient(configuration)
    current = client
    return client
  }

  private let configuration: String
  /// Nil if the setting is malformed. Empty if there is none, which turns delivery off.
  private var keys: [SigningKey]?

  private init(_ configuration: String) {
    self.configuration = configuration
    keys = Self.parse(configuration)
  }

  private static func parse(_ text: String) -> [SigningKey]? {
    if text.utf8.allSatisfy({ $0 == 0x20 || (0x09...0x0D).contains($0) }) { return [] }
    guard let entries = try? JSON.parse(text).array, entries.count <= 8 else { return nil }
    var keys: [SigningKey] = []
    for entry in entries {
      let isID = { (byte: UInt8) in isDigit(byte) || (0x41...0x5A).contains(byte) }
      guard let object = entry.object, object.keys.count == 5, let environment = object["environment"]?.string,
        environment == "sandbox" || environment == "production", let topic = object["topic"]?.string,
        Devices.isTopic(topic), let keyID = object["key_id"]?.string, keyID.matches(10...10, isID),
        let teamID = object["team_id"]?.string, teamID.matches(10...10, isID),
        let pem = object["private_key"]?.string, (1...4096).contains(pem.characterCount),
        !keys.contains(where: { ($0.environment == environment && $0.topic == topic) || $0.keyID == keyID })
      else { return nil }
      keys.append(SigningKey(environment: environment, topic: topic, keyID: keyID, teamID: teamID, pem: pem))
    }
    return keys
  }

  func deliver(_ request: APNsRequest) async -> APNsResult {
    guard let keys else {
      Log.text(.error, ["event": "apns_configuration_invalid"])
      return .failed
    }
    let startedAt = JavaScript.now()
    guard let index = keys.firstIndex(where: { $0.environment == request.environment && $0.topic == request.topic })
    else { return .notConfigured }
    guard let jwt = try? await jwt(ofKey: index) else {
      Log.text(.error, ["event": "apns_signing_failed"])
      return .failed
    }
    let response: IncomingResponse
    do {
      let timeout = Duration.milliseconds(min(request.timeoutMilliseconds, Self.maximumTimeout))
      response = try await Fetcher.global.open(try request.httpRequest(jwt: jwt), timeout: timeout)
    } catch {
      // The error may include the URL and so the device token.
      if case .javaScript(name: "TimeoutError", _) = error as? WorkersError { return .retry(delaySeconds: 60) }
      Log.text(.error, ["event": "apns_transport_or_signing_failed"])
      return .retry(delaySeconds: 60)
    }
    let status = response.status.code
    Telemetry.apnsResponse(status: status, kind: request.kind.rawValue).record()
    // From here on APNs has decided, so a body that breaks off must not cause another push.
    guard status == 400 || status == 410 else {
      await response.cancel()
      switch status {
      case 200: return .sent
      case 429: return .retry(delaySeconds: 60)
      // Apple requires a wait of 15 minutes.
      case 500...599: return .retry(delaySeconds: 900)
      case 403: Log.text(.error, ["event": "apns_auth_failed", "status": 403])
      default: break
      }
      return .failed
    }
    guard let reason = await Reason(response) else { return .failed }
    switch (status, reason.name) {
    case (400, "BadDeviceToken"): return .invalidToken(before: startedAt)
    case (410, "Unregistered"):
      guard let timestamp = reason.timestamp else { return .failed }
      return .invalidToken(before: min(startedAt, timestamp))
    default: return .failed
    }
  }

  private struct Reason {
    let name: String
    let timestamp: Int64?

    /// Nil for a body that is long, broken, or of another shape.
    init?(_ response: IncomingResponse) async {
      guard let body = try? await response.body(maximumSize: 1024),
        let json = try? JSON.parse(String(decoding: body.withoutByteOrderMark, as: UTF8.self)),
        let name = json["reason"]?.string, name.characterCount <= 128
      else { return nil }
      if let value = json["timestamp"] {
        guard let timestamp = value.integer, timestamp >= 0 else { return nil }
        self.timestamp = timestamp
      } else {
        timestamp = nil
      }
      self.name = name
    }
  }

  private struct SigningError: Error {}

  /// Returns the same JWT for 50 minutes. Fails if the clock went back, instead of signing too often.
  private func jwt(ofKey index: Int) async throws -> String {
    let now = JavaScript.now()
    let previous = keys?[index].token
    if let token = previous {
      guard now >= token.issuedAt else { throw SigningError() }
      if now - token.issuedAt < Self.refreshMilliseconds { return token.value }
    }
    let value = try await sign(withKey: index, now: now)
    // A concurrent request may have signed meanwhile, even with a later time. Use the first one for both.
    if let token = keys?[index].token, token.issuedAt != previous?.issuedAt { return token.value }
    keys?[index].token = (now, value)
    return value
  }

  private func sign(withKey index: Int, now: Int64) async throws -> String {
    guard let configuration = keys?[index] else { throw SigningError() }
    let key: ECDSA<P256, SHA256>.PrivateKey
    if let imported = configuration.key {
      key = imported
    } else {
      guard let der = Self.der(ofPEM: configuration.pem) else { throw SigningError() }
      key = try await ECDSA<P256, SHA256>.PrivateKey(pkcs8: der)
      keys?[index].key = key
    }
    let parts: [JSON] = [
      ["alg": "ES256", "kid": .string(configuration.keyID)],
      ["iss": .string(configuration.teamID), "iat": JSON(now / 1000)],
    ]
    let message = parts.map { Base64URL.encode(Array($0.text.utf8)) }.joined(separator: ".")
    return "\(message).\(Base64URL.encode(try await key.signature(for: Array(message.utf8))))"
  }

  private static func der(ofPEM pem: String) -> [UInt8]? {
    let isSpace = { (byte: UInt8) in byte == 0x20 || (0x09...0x0D).contains(byte) }
    var bytes = Array(pem.utf8)[...]
    while let last = bytes.last, isSpace(last) { bytes.removeLast() }
    let header = Array("-----BEGIN PRIVATE KEY-----".utf8), footer = Array("-----END PRIVATE KEY-----".utf8)
    guard bytes.starts(with: header), bytes.dropFirst(header.count).suffix(footer.count).elementsEqual(footer) else {
      return nil
    }
    let body = bytes.dropFirst(header.count).dropLast(footer.count)
    guard let first = body.first, let last = body.last, isSpace(first), isSpace(last) else { return nil }
    return decodeBase64(body.filter { !isSpace($0) })
  }
}

extension APNsRequest {
  func httpRequest(jwt: String) throws -> Request {
    let host = environment == "production" ? "api.push.apple.com" : "api.sandbox.push.apple.com"
    var headers: HTTPFields = [
      .authorization: "bearer \(jwt)",
      .contentType: "application/json",
      .init("apns-topic")!: topic,
      .init("apns-push-type")!: kind.rawValue,
      .init("apns-priority")!: kind == .alert ? "10" : "5",
      .init("apns-id")!: id,
      .init("apns-expiration")!: String(expiresAt / 1000),
    ]
    headers[.init("apns-collapse-id")!] = collapseID
    return try Request(
      method: .post, url: "https://\(host)/3/device/\(token.text)", headers: headers, body: Array(payload.text.utf8))
  }
}
