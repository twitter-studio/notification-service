import CloudflareWorkers

/// Throws 429 over the limit. The `key` combines the scope (IP or installation) and purpose.
func enforceRateLimit(_ env: Env, _ limiter: RateLimiter.Name, key: String) async throws {
  guard try await env.rateLimiter(limiter).allows(key) else {
    // The period in wrangler.jsonc is 60 seconds.
    throw Problem(429, "Too Many Requests", headers: [.retryAfter: "60"])
  }
}

/// Cloudflare's source IP, for anonymous requests. ADR-0006 explains the grouping.
enum ClientAddress {
  /// Groups IPv6 by /64 because ISPs allocate at least that much to one user. IPv4-mapped and NAT64
  /// addresses count as IPv4. Addresses that start with 64 zero bits are not grouped because unrelated
  /// IPv4 users would share a bucket. Unreadable values count as they are.
  static func key(_ headers: HTTPFields) -> String {
    let header = headers[.connectingIP] ?? "unknown"
    guard let groups = parseIPv6(header) else { return "ip:\(header)" }
    func isZero(_ range: Range<Int>) -> Bool { groups[range].allSatisfy { $0 == 0 } }
    let isMapped = isZero(0..<5) && groups[5] == 0xFFFF
    let isNAT64 = groups[0] == 0x64 && groups[1] == 0xFF9B && isZero(2..<6)
    if isMapped || isNAT64 {
      return "ip:" + [groups[6] >> 8, groups[6] & 0xFF, groups[7] >> 8, groups[7] & 0xFF].map { String($0) }.joined(separator: ".")
    }
    let hex = groups.map { String($0, radix: 16) }
    if isZero(0..<4) { return "ip6:\(hex.joined(separator: ":"))" }
    return "ip6:\(hex[..<4].joined(separator: ":"))::/64"
  }

  /// Requests from Workers of other zones share one address, so they count by the zone that Cloudflare
  /// names in `CF-Worker`.
  static func authenticationKey(_ headers: HTTPFields) -> String {
    let otherZones: [UInt16] = [0x2A06, 0x98C0, 0x3600, 0, 0, 0, 0, 0x103]
    guard parseIPv6(headers[.connectingIP] ?? "") == otherZones else { return key(headers) }
    let zone = (headers[.worker] ?? "").utf8.map { (0x41...0x5A).contains($0) ? $0 + 0x20 : $0 }
    let isName = zone.allSatisfy { isLetterOrDigit($0) || $0 == UInt8(ascii: ".") || $0 == UInt8(ascii: "-") }
    guard let first = zone.first, let last = zone.last, zone.count <= 253, isName, isLetterOrDigit(first),
      isLetterOrDigit(last)
    else { return "worker:unknown" }
    return "worker:\(String(decoding: zone, as: UTF8.self))"
  }

  /// Eight 16-bit groups, including `::` compression and dotted IPv4 tails.
  static func parseIPv6(_ address: String) -> [UInt16]? {
    let bytes = Array(address.utf8)
    let colon = UInt8(ascii: ":")
    guard bytes.contains(colon) else { return nil }
    var halves: [[UInt8]] = [[]]
    var index = 0
    while index < bytes.count {
      if bytes[index] == colon, index + 1 < bytes.count, bytes[index + 1] == colon {
        halves.append([])
        index += 2
      } else {
        halves[halves.count - 1].append(bytes[index])
        index += 1
      }
    }
    guard halves.count <= 2, let head = groups(halves[0], isLast: halves.count == 1) else { return nil }
    guard halves.count == 2 else { return head.count == 8 ? head : nil }
    guard let tail = groups(halves[1], isLast: true), head.count + tail.count < 8 else { return nil }
    return head + Array(repeating: 0, count: 8 - head.count - tail.count) + tail
  }

  private static func groups(_ half: [UInt8], isLast: Bool) -> [UInt16]? {
    guard !half.isEmpty else { return [] }
    let parts = half.split(separator: UInt8(ascii: ":"), omittingEmptySubsequences: false)
    var groups: [UInt16] = []
    for (index, part) in parts.enumerated() {
      if isLast, index == parts.count - 1, part.contains(UInt8(ascii: ".")) {
        guard let octets = parseIPv4(part) else { return nil }
        groups += [octets[0] << 8 | octets[1], octets[2] << 8 | octets[3]]
      } else {
        guard (1...4).contains(part.count) else { return nil }
        var group: UInt16 = 0
        for byte in part {
          guard let digit = hexDigit(byte) else { return nil }
          group = group << 4 | UInt16(digit)
        }
        groups.append(group)
      }
    }
    return groups
  }

  private static func parseIPv4(_ text: ArraySlice<UInt8>) -> [UInt16]? {
    let parts = text.split(separator: UInt8(ascii: "."), omittingEmptySubsequences: false)
    guard parts.count == 4 else { return nil }
    var octets: [UInt16] = []
    for part in parts {
      guard (1...3).contains(part.count), part.allSatisfy(isDigit) else { return nil }
      let octet = part.reduce(UInt16(0)) { $0 * 10 + UInt16($1 - 0x30) }
      guard octet <= 255 else { return nil }
      octets.append(octet)
    }
    return octets
  }
}
