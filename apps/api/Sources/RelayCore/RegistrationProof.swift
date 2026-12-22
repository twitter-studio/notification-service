import CloudflareWorkers

/// The proof that a request carries, with its shape checked.
struct AppAttestProof {
  let json: JSON

  /// Nil if the request has none. Throws 422 for another shape.
  init?(_ json: JSON?) throws {
    guard let json else { return nil }
    guard let object = json.object, object.keys.count == 3, let kind = object["kind"]?.string,
      kind == "attestation" || kind == "assertion", object["key_id"]?.string?.characterCount == 43,
      let data = object["data"]?.string, (1...87_382).contains(data.characterCount)
    else { throw Problem.invalidBody }
    self.json = json
  }
}

/// The App Attest key stored for an installation.
struct StoredAttestation {
  let keyID, publicKey, appID, environment: String
  let counter: Int64

  fileprivate var json: JSON {
    [
      "keyId": .string(keyID),
      "publicKey": .string(publicKey),
      "counter": JSON(counter),
      "appId": .string(appID),
      "environment": .string(environment),
    ]
  }
}

struct NewAttestation {
  let keyID, publicKey, appID, environment, receiptCiphertext: String
}

/// What App Attest verification found, which the database writes depend on.
enum SessionAttestation {
  case none
  case initial(NewAttestation, previousKeyID: String?)
  case assertion(keyID: String, previousCounter: Int64, counter: Int64)

  /// Verifies the proof in TypeScript (`src/swift/relay.ts`, ADR-0017). Throws 401 or 428 as a `Problem`.
  static func verify(
    _ proof: AppAttestProof?, existing: StoredAttestation?, clientData: String, now: Int64, _ env: Env
  ) async throws -> SessionAttestation {
    let body: JSON = [
      "proof": proof?.json,
      "existing": existing?.json,
      "clientData": .string(clientData),
      "now": JSON(now),
    ]
    let request = try Request(
      method: .post, url: "https://app-attest.invalid/", headers: [.contentType: "application/json"],
      body: Array(body.text.utf8))
    let response = try await env.service("APP_ATTEST").fetch(request)
    guard let json = try? JSON.parse(response.text) else { throw WorkersError.unexpectedValue("APP_ATTEST") }
    let status = response.status.code
    if status == 401 || status == 428, let title = json["title"]?.string {
      throw Problem(status, title, json["detail"]?.string)
    }
    guard status == 200, let result = SessionAttestation(json) else {
      throw WorkersError.unexpectedValue("APP_ATTEST")
    }
    return result
  }

  private init?(_ json: JSON) {
    switch json["kind"]?.string {
    case "none": self = .none
    case "initial":
      guard let value = json["value"], let keyID = value["keyId"]?.string, let publicKey = value["publicKey"]?.string,
        let appID = value["appId"]?.string, let environment = value["environment"]?.string,
        let receipt = value["receiptCiphertext"]?.string, value["counter"]?.integer == 0
      else { return nil }
      self = .initial(
        NewAttestation(
          keyID: keyID, publicKey: publicKey, appID: appID, environment: environment, receiptCiphertext: receipt),
        previousKeyID: json["previousKeyId"]?.string)
    case "assertion":
      guard let keyID = json["keyId"]?.string, let previous = json["previousCounter"]?.integer,
        let counter = json["counter"]?.integer
      else { return nil }
      self = .assertion(keyID: keyID, previousCounter: previous, counter: counter)
    default: return nil
    }
  }
}
