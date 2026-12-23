package import AppAttest
import CloudflareWorkers

/// The nonsecret `APP_ATTEST_POLICY` setting (ADR-0014).
package struct AppAttestPolicy {
  struct Invalid: Error {}

  let isInviteOnly: Bool
  package let appID: String
  let environment: String

  var isProduction: Bool { environment == "production" }
  package var appAttestEnvironment: AppAttestEnvironment { isProduction ? .production : .development }

  init(_ env: Env) throws {
    guard let json = try? JSON.parse(try env.string("APP_ATTEST_POLICY")), let object = json.object,
      object.keys.count == 3, let mode = object["mode"]?.string, let environment = object["environment"]?.string,
      ["invite_only", "required"].contains(mode), ["development", "production"].contains(environment),
      let appID = object["appId"]?.string, case let bytes = Array(appID.utf8), bytes.count > 11,
      bytes[..<10].allSatisfy({ isDigit($0) || (0x41...0x5A).contains($0) }), bytes[10] == UInt8(ascii: "."),
      bytes[11...].allSatisfy({ isLetterOrDigit($0) || $0 == UInt8(ascii: ".") || $0 == UInt8(ascii: "-") })
    else { throw Invalid() }
    isInviteOnly = mode == "invite_only"
    self.appID = appID
    self.environment = environment
  }
}

/// Whether a public operation is switched on (ADR-0015).
func isPublicOperationEnabled(_ env: Env, _ operation: String) throws -> Bool {
  if (try? env.string("PUBLIC_TRIAL")) != nil { return false }
  let policy = try AppAttestPolicy(env)
  return policy.isInviteOnly || !policy.isProduction || (try? env.string(operation)) == "true"
}
