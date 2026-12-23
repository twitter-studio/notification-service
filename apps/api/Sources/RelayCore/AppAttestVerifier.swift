package import AppAttest
package import CloudflareWorkers
import WebCrypto

/// Creates the verifier for the policy of a request. The relay trusts only Apple's roots, which the library
/// holds. `TestRelay` replaces this to trust the roots of a test. Only code that imports the testing interface
/// of the library can name other roots, and nothing in the deployed program does.
package struct AppAttestVerifier {
  package let appAttest: (AppAttestPolicy, Env) throws -> AppAttest<HostCryptography>

  package init(_ appAttest: @escaping (AppAttestPolicy, Env) throws -> AppAttest<HostCryptography>) {
    self.appAttest = appAttest
  }

  package static var apple: AppAttestVerifier {
    AppAttestVerifier { policy, _ in
      AppAttest(appID: policy.appID, environment: policy.appAttestEnvironment, cryptography: HostCryptography())
    }
  }
}

/// Web Crypto, which rejects public keys that are not on the curve.
package struct HostCryptography: AppAttestCryptography {
  package init() {}

  package func sha256(_ data: [UInt8]) async throws -> [UInt8] { try await SHA256.hash(data) }

  package func sha384(_ data: [UInt8]) async throws -> [UInt8] { try await SHA384.hash(data) }

  package func isValidSignature(
    _ signature: [UInt8], for message: [UInt8], publicKey: [UInt8], curve: AppAttestCurve, hash: AppAttestHash
  ) async throws -> Bool {
    switch (curve, hash) {
    case (.p256, .sha256):
      try await ECDSA<P256, SHA256>.PublicKey(x963: publicKey).isValid(signature, for: message)
    case (.p256, .sha384):
      try await ECDSA<P256, SHA384>.PublicKey(x963: publicKey).isValid(signature, for: message)
    case (.p384, .sha256):
      try await ECDSA<P384, SHA256>.PublicKey(x963: publicKey).isValid(signature, for: message)
    case (.p384, .sha384):
      try await ECDSA<P384, SHA384>.PublicKey(x963: publicKey).isValid(signature, for: message)
    }
  }
}
