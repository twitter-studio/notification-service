import AppAttest
import CloudflareWorkers

/// The proof that a request carries, with its shape checked.
struct AppAttestProof {
  enum Kind: String { case attestation, assertion }

  let kind: Kind
  let keyID, data: String

  /// Nil if the request has none. Throws 422 for another shape.
  init?(_ json: JSON?) throws {
    guard let json else { return nil }
    guard let object = json.object, object.keys.count == 3,
      let kind = object["kind"]?.string.flatMap({ Kind(rawValue: $0) }),
      let keyID = object["key_id"]?.string, keyID.characterCount == 43,
      let data = object["data"]?.string, (1...87_382).contains(data.characterCount)
    else { throw Problem.invalidBody }
    self.kind = kind
    self.keyID = keyID
    self.data = data
  }
}

/// The App Attest key stored for an installation.
struct StoredAttestation {
  let keyID, publicKey, appID, environment: String
  let counter: Int64
}

struct NewAttestation {
  let keyID, publicKey, appID, environment, receiptCiphertext: String
}

/// What App Attest verification found, which the database writes depend on.
enum SessionAttestation {
  case none
  case initial(NewAttestation, previousKeyID: String?)
  case assertion(keyID: String, previousCounter: Int64, counter: Int64)
  /// A new DeviceCheck token that must be recorded.
  case deviceCheck(Challenge.Consumed)
  /// No new proof for an installation that enrolled with DeviceCheck.
  case enrolledWithDeviceCheck

  /// Verifies the proof for the signed message `clientData` (ADR-0014). Throws 401 for an invalid proof, and
  /// 428 if the installation must attest its key first. The DeviceCheck token counts only without a proof.
  static func verify(
    _ proof: AppAttestProof?, deviceCheckToken: String? = nil, existing: StoredAttestation?, clientData: String,
    now: Int64, _ verifier: AppAttestVerifier, _ env: Env
  ) async throws -> SessionAttestation {
    let policy = try AppAttestPolicy(env)
    guard let proof else {
      // An installation with an App Attest key never goes back to a weaker proof.
      guard existing == nil else { throw Problem.invalidCredentials }
      if let deviceCheckToken, let deviceCheck = try DeviceCheck(env) {
        return .deviceCheck(try await deviceCheck.verify(deviceCheckToken, policy, now: now))
      }
      guard policy.isInviteOnly else { throw Problem.invalidCredentials }
      return .none
    }
    guard let keyID = Base64URL.decode(proof.keyID), keyID.count == 32, let object = Base64URL.decode(proof.data)
    else { throw Problem.invalidCredentials }
    let appAttest = try verifier.appAttest(policy, env)
    let clientData = Array(clientData.utf8)

    switch proof.kind {
    case .attestation:
      // Attesting the stored key again would reset its counter.
      guard existing?.keyID != proof.keyID else { throw Problem.invalidCredentials }
      let verified: VerifiedAttestation
      do {
        verified = try await appAttest.verifyAttestation(object, keyID: keyID, clientData: clientData, now: now)
      } catch {
        Telemetry.attestationRejected(stage: error.stage.rawValue).record()
        throw Problem.invalidCredentials
      }
      let receipt = try await DeviceTokenKeys(env).sealReceipt(verified.receipt, keyID: proof.keyID)
      let new = NewAttestation(
        keyID: proof.keyID, publicKey: Base64URL.encode(verified.publicKey), appID: policy.appID,
        environment: policy.environment, receiptCiphertext: receipt)
      return .initial(new, previousKeyID: existing?.keyID)

    case .assertion:
      guard let existing, existing.keyID == proof.keyID else {
        throw Problem(428, "Precondition Required", "An attestation is required.")
      }
      guard existing.appID == policy.appID, existing.environment == policy.environment,
        let publicKey = Base64URL.decode(existing.publicKey)
      else { throw Problem.invalidCredentials }
      do {
        // No counter is above a stored one that does not fit, so clamping rejects the assertion.
        let verified = try await appAttest.verifyAssertion(
          object, publicKey: publicKey, previousCounter: UInt32(clamping: existing.counter), clientData: clientData)
        return .assertion(
          keyID: existing.keyID, previousCounter: existing.counter, counter: Int64(verified.counter))
      } catch {
        Telemetry.assertionRejected(stage: error.stage.rawValue).record()
        throw Problem.invalidCredentials
      }
    }
  }
}
