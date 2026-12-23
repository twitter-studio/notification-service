package import AppAttest
package import CloudflareWorkers

/// Creates the verifier for the policy of a request. The relay trusts only Apple's roots, which the library
/// holds. `TestRelay` replaces this to trust the roots of a test. Only code that imports the testing interface
/// of the library can name other roots, and nothing in the deployed program does.
package struct AppAttestVerifier {
  package let appAttest: (AppAttestPolicy, Env) throws -> AppAttest<WebCryptography>

  package init(_ appAttest: @escaping (AppAttestPolicy, Env) throws -> AppAttest<WebCryptography>) {
    self.appAttest = appAttest
  }

  package static var apple: AppAttestVerifier {
    AppAttestVerifier { policy, _ in
      AppAttest(appID: policy.appID, environment: policy.appAttestEnvironment)
    }
  }
}
