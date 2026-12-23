package import CloudflareWorkers

package enum App {
  /// Request body size limits (design §4).
  static let maximumBody = 4 * 1024
  static let maximumEnrollmentBody = 96 * 1024
  static let maximumSessionBody = 16 * 1024

  /// The library reads the body before `handle` runs, so this limit applies before authentication and
  /// rate limits. Other paths ignore their body.
  package static func maximumBodySize(for request: HTTPRequest) -> Int {
    switch request.decodedPath {
    case "/v1/enrollments": maximumEnrollmentBody
    case "/v1/sessions": maximumSessionBody
    case let path where isV1(path): maximumBody
    default: 0
    }
  }

  package static func responseToOversizedBody(for request: HTTPRequest) -> Response {
    let path = request.decodedPath
    return finish(path: path, isHead: request.method == .head) { requestID in
      if isV1(path) { return Problem(413, "Content Too Large").response(requestID: requestID) }
      return simpleResponse(request.method, path) ?? Problem(404, "Not Found").response(requestID: requestID)
    }
  }

  /// The TypeScript version reads the body only under `/v1`.
  package static func responseToUnreadableBody(for request: HTTPRequest) -> Response {
    let path = request.decodedPath
    guard isV1(path) else { return responseToOversizedBody(for: request) }
    return finish(path: path, isHead: false) { requestID in
      Log.text(.error, ["event": "unhandled_error", "request_id": .string(requestID)])
      return Problem(500, "Internal Server Error").response(requestID: requestID)
    }
  }

  private static func isV1(_ path: String) -> Bool { path == "/v1" || path.after("/v1/") != nil }

  package static func handle(
    _ request: Request, _ env: Env, _ context: ExecutionContext, _ gateway: PushGateway,
    _ verifier: AppAttestVerifier
  ) async -> Response {
    let requestID = JavaScript.randomUUID()
    let path = request.head.decodedPath
    let response: Response
    do {
      response = try await route(request, path, env, context, gateway, verifier, requestID: requestID)
    } catch let problem as Problem {
      response = problem.response(requestID: requestID)
    } catch {
      // External API errors may include tokens or secrets. Keep them out of responses and logs.
      Log.text(.error, ["event": "unhandled_error", "request_id": .string(requestID)])
      response = Problem(500, "Internal Server Error").response(requestID: requestID)
    }
    return finish(response, path: path, isHead: request.method == .head, requestID: requestID)
  }

  private static func route(
    _ request: Request, _ path: String, _ env: Env, _ context: ExecutionContext, _ gateway: PushGateway,
    _ verifier: AppAttestVerifier, requestID: String
  ) async throws -> Response {
    if let response = simpleResponse(request.method, path) { return response }
    switch (request.method == .head ? .get : request.method, path) {
    case (.post, "/v1/enrollments/challenge"): return try await Challenge.respond(to: request, env)
    case (.post, "/v1/enrollments"): return try await Enrollment.respond(to: request, env, verifier)
    case (.post, "/v1/sessions"): return try await SessionRenewal.respond(to: request, env, verifier)
    case (.get, "/v1/settings"): return try await Account.settings(for: request, env)
    case (.delete, "/v1/account"): return try await Account.delete(request, env)
    case (.post, "/v1/notifications"):
      return try await Notifications.relay(request, env, context, gateway, requestID: requestID)
    case (.post, "/v1/notifications/test"): return try await Notifications.test(request, env, gateway)
    case (.post, "/v1/relay-credentials/rotate"): return try await RelayCredentials.rotate(request, env)
    case (.delete, _):
      if let id = parameter(of: path, after: "/v1/relay-credentials/") {
        return try await RelayCredentials.revoke(id, request, env)
      }
      if let id = parameter(of: path, after: "/v1/devices/") { return try await Devices.pause(id, request, env) }
      throw Problem(404, "Not Found")
    case (.put, _):
      guard let id = parameter(of: path, after: "/v1/devices/") else { throw Problem(404, "Not Found") }
      return try await Devices.register(id, request, env, gateway)
    case (.post, _):
      guard let id = parameter(of: path, after: "/v1/devices/", before: "/verification") else {
        throw Problem(404, "Not Found")
      }
      return try await Devices.verify(id, request, env)
    default: throw Problem(404, "Not Found")
    }
  }

  /// The one segment between the prefix and the suffix.
  private static func parameter(of path: String, after prefix: String, before suffix: String = "") -> String? {
    guard let rest = path.after(prefix).map({ Array($0.utf8) }), rest.count > suffix.utf8.count,
      rest.suffix(suffix.utf8.count).elementsEqual(suffix.utf8)
    else { return nil }
    let value = rest.dropLast(suffix.utf8.count)
    return value.contains(UInt8(ascii: "/")) ? nil : String(decoding: value, as: UTF8.self)
  }

  /// Answers that need neither a body nor bindings.
  private static func simpleResponse(_ method: HTTPRequest.Method, _ path: String) -> Response? {
    // Return only status. Versions, settings, and secret availability could reveal the deployment
    // configuration.
    guard path == "/health", method == .get || method == .head else { return nil }
    return .json(["status": "ok"])
  }

  /// Ignores the caller's X-Request-Id so callers cannot make their logs look like another request's.
  private static func finish(path: String, isHead: Bool, _ respond: (_ requestID: String) -> Response) -> Response {
    let requestID = JavaScript.randomUUID()
    return finish(respond(requestID), path: path, isHead: isHead, requestID: requestID)
  }

  private static func finish(_ response: Response, path: String, isHead: Bool, requestID: String) -> Response {
    var response = response
    if isHead { response.body = [] }
    response.headers[.requestID] = requestID
    // Responses contain sessions, relay credentials, and challenges. Keep them out of intermediary
    // and browser caches.
    if isV1(path) { response.headers[.cacheControl] = "no-store" }
    Telemetry.httpRequest(requestID: requestID, status: response.status.code).record()
    return response
  }
}

extension HTTPField.Name {
  static let requestID = Self("X-Request-Id")!
  static let connectingIP = Self("CF-Connecting-IP")!
  static let worker = Self("CF-Worker")!
}

extension HTTPRequest {
  /// Decoded like Hono decodes it before matching: `%2F` and `%25` stay, and so do bytes that are not
  /// UTF-8.
  var decodedPath: String {
    let path = String((path ?? "/").split(separator: "?", maxSplits: 1, omittingEmptySubsequences: false)[0])
    let bytes = Array(path.utf8)
    guard bytes.contains(UInt8(ascii: "%")) else { return path }
    var protected: [UInt8] = []
    for (index, byte) in bytes.enumerated() {
      protected.append(byte)
      if byte == UInt8(ascii: "%"), bytes[(index + 1)...].starts(with: "25".utf8) { protected += "25".utf8 }
    }
    if let decoded = JavaScript.decodeURI(String(decoding: protected, as: UTF8.self)) { return decoded }
    // Decode each run of escapes alone, so one bad run does not keep the others encoded.
    var result = ""
    var index = 0
    while index < protected.count {
      var end = index
      while end + 2 < protected.count, protected[end] == UInt8(ascii: "%"), hexDigit(protected[end + 1]) != nil,
        hexDigit(protected[end + 2]) != nil
      { end += 3 }
      if end > index {
        let run = String(decoding: protected[index..<end], as: UTF8.self)
        result += JavaScript.decodeURI(run) ?? run
        index = end
      } else {
        var next = index + 1
        while next < protected.count, protected[next] != UInt8(ascii: "%") { next += 1 }
        result += String(decoding: protected[index..<next], as: UTF8.self)
        index = next
      }
    }
    return result
  }
}
