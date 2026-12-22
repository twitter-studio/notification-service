import CloudflareWorkers

/// The nonsecret `APP_ATTEST_POLICY` setting (ADR-0014).
struct AppAttestPolicy {
  struct Invalid: Error {}

  let isInviteOnly: Bool
  let isProduction: Bool

  init(_ env: Env) throws {
    guard let json = try? JSON.parse(try env.string("APP_ATTEST_POLICY")), let object = json.object,
      object.keys.count == 3, let mode = object["mode"]?.string, let environment = object["environment"]?.string,
      ["invite_only", "required"].contains(mode), ["development", "production"].contains(environment),
      let appID = object["appId"]?.string.map({ Array($0.utf8) }), appID.count > 11,
      appID[..<10].allSatisfy({ isDigit($0) || (0x41...0x5A).contains($0) }), appID[10] == UInt8(ascii: "."),
      appID[11...].allSatisfy({ isLetterOrDigit($0) || $0 == UInt8(ascii: ".") || $0 == UInt8(ascii: "-") })
    else { throw Invalid() }
    isInviteOnly = mode == "invite_only"
    isProduction = environment == "production"
  }
}

/// Whether a public operation is switched on (ADR-0015).
func isPublicOperationEnabled(_ env: Env, _ operation: String) throws -> Bool {
  if (try? env.string("PUBLIC_TRIAL")) != nil { return false }
  let policy = try AppAttestPolicy(env)
  return policy.isInviteOnly || !policy.isProduction || (try? env.string(operation)) == "true"
}
