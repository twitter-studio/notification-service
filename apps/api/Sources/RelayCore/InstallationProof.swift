import CloudflareWorkers

/// A challenge signed with the device key, for operations that a session alone must not allow.
struct InstallationProof {
  let challenge, signature: String

  init(_ json: JSON) throws {
    challenge = try json.string("challenge", maximum: 512)
    signature = try json.string("signature", maximum: 128)
  }

  /// Throws 401 unless the session's installation signed `message` for a fresh challenge.
  func verify(
    _ purpose: Challenge.Purpose, _ session: Session, message: (_ challenge: String, _ installationID: String) -> String,
    now: Int64, _ env: Env
  ) async throws -> Challenge.Consumed {
    let consumed = try await Challenge.verify(challenge, purpose, now: now, env)
    let installation = try await Installations(database: try env.d1(.main)).active(session.installationID)
    let invalid = Problem(401, "Unauthorized", "The signature is invalid.")
    guard let installation, installation.accountID == session.accountID else { throw invalid }
    // Enrollment checked the format, so another one is a failure of the relay.
    guard let publicKey = InstallationKey.parse(installation.publicKey) else {
      throw WorkersError.unexpectedValue("public_key")
    }
    let message = message(challenge, session.installationID)
    guard await InstallationKey.isValid(signature, for: message, publicKey: publicKey) else { throw invalid }
    return consumed
  }
}
