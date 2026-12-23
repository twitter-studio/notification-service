import WebCrypto

/// Only `hash` goes to the database. The text is returned once, when it is issued (ADR-0006). The
/// prefix helps secret scanning.
struct BearerToken {
  enum Kind: String {
    case session = "tss_"
    case relay = "tsr_"
    /// Travels by push to prove who holds a device token.
    case verification = "tsv_"
  }

  /// SHA-256 in Base64URL. A type of its own keeps plaintext out of the database.
  struct Hash {
    let text: String

    init(of token: String) async throws { text = Base64URL.encode(try await SHA256.hash(Array(token.utf8))) }
  }

  let text: String
  let hash: Hash

  init(_ kind: Kind) async throws {
    text = kind.rawValue + Base64URL.encode(try SecureRandom.bytes(count: 32))
    hash = try await Hash(of: text)
  }
}

/// Compares hashes, so the timing reveals nothing about the texts.
func constantTimeEqual(_ a: String, _ b: String) async throws -> Bool {
  let left = try await SHA256.hash(Array(a.utf8)), right = try await SHA256.hash(Array(b.utf8))
  return zip(left, right).reduce(UInt8(0)) { $0 | ($1.0 ^ $1.1) } == 0
}
