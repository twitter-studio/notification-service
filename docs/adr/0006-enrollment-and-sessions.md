# ADR-0006: Device enrollment and sessions

Status: Accepted / 2026-11-04

Note (2026-12-24): The relay moved to Swift ([ADR-0017](0017-swift-wasm.md)). Function and file names below are those of the TypeScript version, which is removed. The decisions stand. The code is in `apps/api/Sources/RelayCore`. `test/security/installation-key.test.ts` now tests the helper with which tests act as the app.

## Context

Sections 3 (steps 1–3) and 4 of design v1.1 require challenge-based enrollment, proof of key possession, short-lived sessions and a relay credential shown only once. Section 3 also calls for binding App Attest to enrollment when available. If we cannot implement that safely during prototyping, we must restrict enrollment to test accounts and document unverified enrollment as a release blocker.

## Decision

### Device keys and signatures

- **Device key.** Generate an ECDSA P-256 key in the iOS Secure Enclave (CryptoKit's `SecureEnclave.P256.Signing.PrivateKey`).
  - Encode the public key as an uncompressed X9.63 point (65 bytes starting with 0x04, CryptoKit's `x963Representation`).
  - Use a 64-byte r‖s signature (CryptoKit's `rawRepresentation`). Sign the SHA-256 digest of the message, matching CryptoKit's `signature(for:)`. A test fixture includes a public key and signature generated with CryptoKit (`test/security/installation-key.test.ts`).
  - Simulator lacks a Secure Enclave. Development builds only may use a software key (`P256.Signing.PrivateKey`) stored in Keychain. The server cannot distinguish these keys, so treat enrollment as unverified (see “Prototype restrictions” below).
- **Byte encoding.** Encode public keys, signatures and challenge contents as Base64URL without `=` padding. Set unused bits in the final character to zero. Reject other encodings (padding, `+` and `/`, or nonzero unused bits), even if they decode to the same bytes.
  - Store public keys as strings and compare them as strings. Accepting multiple encodings would allow separate accounts for the same key and bypass a suspended account's 403 response.
  - On iOS, `base64EncodedString()` returns standard Base64 with `+`, `/` and `=`. The app replaces the first two with `-` and `_` and removes `=`.
- **Signed message.** Separate the purpose, challenge and subject with newlines. Including the purpose prevents signature reuse across operations.
  - Enrollment uses `twitter-studio/enroll/v1\n<challenge>\n<public key>`.
  - Sessions use `twitter-studio/session/v1\n<challenge>\n<installation ID>`.

### Challenges

- Sign each value (`c1.<content>.<HMAC>`) with an HMAC using a server secret (`CHALLENGE_SIGNING_KEY`). Include a nonce, purpose and expiration (5 minutes). Purposes are enroll, session, relay_credential for relay credential rotation (ADR-0007) and device for device registration (ADR-0008).
- Avoid database writes at issuance so anonymous callers cannot consume the D1 write quota (100,000 rows per day on the free plan).
- On use, write the nonce to `used_challenges` as the first operation of the enrollment or session batch. Reusing the challenge returns 409 before creating anything. Invalid signatures leave no record, allowing another attempt with the correct signature.
- Periodic cleanup deletes the record after expiration plus the allowed clock skew between servers (1 minute). Deleting earlier could permit reuse on a server whose clock is behind.
- Generate `CHALLENGE_SIGNING_KEY` separately per environment and keep it distinct from device token keys (ADR-0005). On load, compare it against the check values in `DEVICE_TOKEN_KEY_CHECKS` and fail on a match. The check has no effect while the check values are empty, before production keys exist. If `DEVICE_TOKEN_KEY_CHECKS` is malformed, fail closed and issue no challenges.

### Enrollment (`POST /v1/enrollments`)

- Use an invitation code, challenge, public key and signature to create an account, installation, relay credential and session in one batch (201). Return the relay credential (`tsr_…`) only in this response. Also return its ID (`relay_credential_id`) for rotation and revocation (AUTH-002).
- On enrollment with the same public key, use the key holder's state to decide the outcome.
  - **Active installation.** The caller may have missed the previous response. Verify possession of the key through the signature, then return only a session for the previous account (200). Omit the relay credential. Use rotation (AUTH-002) to replace it. Two concurrent requests still create just one account.
  - **Revoked installation or suspended account.** Return 403.
  - **Deleted account.** The installation row is gone, so enroll as a new account (201).
- **Lost key.** After app deletion, device replacement or loss of a Secure Enclave key, enroll as a new account with a new key. Never link to the previous account by X ID, APNs token or a UUID asserted by the sender (ADR-0001 §2).
  - The user must install the new relay credential in their Worker.
  - When the new installation verifies the same APNs token, ownership moves to the new installation (ADR-0004). Messages sent using the old account's credential no longer reach that device.
  - The old account remains inaccessible to its owner without the key. If a new installation verifies the same APNs token on the same device, the old device row loses verification and drops out of delivery. An active row is then deleted after 30 days (notification-service#14). User-disabled rows remain, as do still-verified rows that never transferred when the user changed devices. Delete these with the account after 180 days of inactivity (ADR-0010).

### Sessions

- Issue a one-hour bearer token (`tss_…`). Renew it by signing a challenge with the device key (`POST /v1/sessions`). We add this endpoint because the design's API list omits renewal.
- During validation (`requireSession`), check expiration, revocation and the active status of both installation and account.
- Allow up to 5 sessions per installation. When creating one, retain the 4 newest existing sessions and remove the rest, including expired and revoked sessions.
- Remove session rows when revoking an installation or deleting an account.
- Even for a missing installation, verify the signature using a fixed key (the P-256 generator point) to prevent timing from revealing whether an installation ID exists.

### Token storage

- Generate session and relay credentials from 32 random bytes. Store only SHA-256 digests in the database. The randomness makes exhaustive search infeasible even with unkeyed SHA-256. Prefixes (`tss_` and `tsr_`) aid secret scanning.
- Set `Cache-Control: no-store` on `/v1` responses to keep secrets out of intermediate caches.

### Rate limits

- Count requests with Workers Rate Limiting bindings (`ratelimits` in `wrangler.jsonc`). Return 429 and `Retry-After: 60` when a limit is exceeded.
  - **Per source IP (`CLIENT_RATE_LIMITER`).** Allow 20 requests per minute across challenges, enrollment and session renewal (one enrollment uses 2 requests). These endpoints have no other available grouping key. The Rate Limiting documentation discourages IP-based limits because many users may share an IP.
    - Group IPv6 by /64. ISPs and VPS providers allocate at least a /64 to individual users, so changing just the address must not bypass the limit. Many residential connections receive a /56 or /48, allowing a user to switch /64s. Only invitation code holders can reach writes, so a /64 is sufficient for now. Add a second limit by /48 if bypasses occur.
    - Count IPv4-mapped IPv6 (`::ffff:0:0/96`) and NAT64 (`64:ff9b::/96`) as IPv4 regardless of representation. Do not group addresses whose first 64 bits are zero (IPv4-compatible addresses, loopback and similar cases). Grouping them could combine IPv4 users arriving in another representation into one bucket, letting one person block enrollment for all. Cloudflare currently sends IPv4 clients as `192.0.2.1`, so this case does not arise.
  - **Per installation (`INSTALLATION_RATE_LIMITER`).** Allow 5 requests per minute across operations that create sessions after signature verification (session renewal and re-enrollment with the same key). Count only after verification to keep other callers from exhausting the quota. Count relay credential rotation and revocation with the same binding under separate keys (ADR-0007).
  - Cloudflare shares `namespace_id` across an account. notification-service uses 1001, 1002, 1003 (ADR-0008), 1004 (ADR-0009) and 1005 (pre-authentication lookups). Give other Workers on the same account different IDs, including staging and an owner's trial notification-worker.
- Counts are approximate per Cloudflare location and may slightly exceed limits. They slow brute-force attempts and exhaustion of D1 writes. Invitation codes rely on length (at least 128 bits) for brute-force resistance.
- Local tests (Miniflare) also count requests. Supply a different IP (`CF-Connecting-IP`) per request in tests.
- The November 2026 official documentation (binding description, pricing and GA announcement) did not specify availability on the free plan. The owner must check before creating the production Worker. `wrangler deploy --dry-run` cannot establish availability.

### Prototype restrictions

- Enrollment requires an invitation code matching the `ENROLLMENT_INVITE_CODE` secret. Reject enrollment when the secret is missing or shorter than 22 characters (16 bytes in Base64URL). Log a short code warning once per isolate without printing its value.
- Return the same 403 when enrollment is closed and when a code is incorrect. Perform the comparison even when closed so response contents and timing do not reveal whether a secret is configured.
- Generate the code from at least 16 random bytes (`node -e 'console.log(crypto.randomBytes(16).toString("base64url"))'`). The owner distributes it to testers, who enter it themselves. Never embed it in the app, where it could be extracted.
- Keep this restriction until App Attest verification is in place (AUTH-003, notification-service#15). Unverified enrollment blocks release.

### Errors

- Return 400 for malformed JSON, 415 for a content type other than `application/json` and 413 for bodies over 4 KiB.
- Return 422 for invalid input without identifying the incorrect value.
- Return 401 for invalid challenges or signatures. Give the same response for a missing installation and a bad signature.
- Return 403 for an invalid invitation, closed enrollment or a key belonging to a revoked installation or suspended account.
- Return 409 for replayed challenges and 429 for rate limits.

## Alternatives considered

- **Store challenges at issuance.** Every anonymous request would require a write and could exhaust the write quota.
- **Track rate limits in D1.** As with storing challenges at issuance, every anonymous call would require a write. Exact counts are possible, but approximate counts suffice to slow brute force and quota exhaustion.
- **Accept DER signatures.** iOS `SecKeyCreateSignature` returns DER, while Web Crypto accepts r‖s. CryptoKit's `rawRepresentation` works directly.
- **Use signed, self-contained session tokens such as JWTs.** Revocation could not take effect immediately. Storing sessions in D1 makes revocation and deletion immediate.
- **Issue individual invitation codes with hashes in D1.** This allows individual revocation but requires a table and administrative procedures. Rotating a single code suffices for a small test group. Reconsider as the group grows.

## Consequences

- The app (IOS-001) generates a Secure Enclave key and sends the public key and signature using the specified format (Base64URL without `=`). Users enter their invitation codes.
- The owner sets `CHALLENGE_SIGNING_KEY` and `ENROLLMENT_INVITE_CODE` when creating the production Worker.
- Check whether the plan supports Rate Limiting bindings before creating the production Worker.
- Periodic cleanup also removes expired used-challenge records and sessions.

## AUTH-003 update

[ADR-0014](0014-app-attest.md) defines initial App Attest attestation, assertions for re-enrollment and session renewal, and the transition away from invitations. The prototype restrictions described above apply to ADR-0014's `invite_only` mode.

## Rate limits before authentication lookups (2026-11-16, #84)

Before authenticating sessions and relay credentials, use `AUTH_RATE_LIMITER` (namespace 1005) to limit each source to 120 requests per 60 seconds. Group IPv6 by /64 using the existing `clientAddressKey`. Keep this separate from the 20-per-minute enrollment limit to accommodate multiple devices on one connection and relays for multiple accounts from one source. Retain the post-authentication limit of 30 per minute per account and the daily cap. On rejection, skip the D1 lookup and return 429 with `Retry-After: 60`.

Cloudflare approximates the limit per location. It cannot strictly cap total requests from distributed sources or overall cost. Record WAF configuration, actual deployment and operational verification separately in #84 and notification-docs#66. We checked the [Cloudflare specification](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/) on 2026-11-16.

Cloudflare sets `CF-Connecting-IP` to the fixed value `2a06:98c0:3600::103` for cross-zone Worker subrequests. For this value, count by the owning zone in `CF-Worker`, which Cloudflare adds to every `fetch` subrequest. Workers under a workers.dev account or in the same zone share a quota. Ignore `CF-Worker` for identification when the source is a regular IP. If the fixed IP is present but the zone is unreadable, apply the shared `worker:unknown` limit to avoid unlimited access. This cannot stop an attacker creating many zones. See [Cloudflare's header documentation](https://developers.cloudflare.com/fundamentals/reference/http-headers/#cf-worker) and [workers-sdk#4367](https://github.com/cloudflare/workers-sdk/issues/4367) for the specification and workers.dev behavior. Verifying these headers in the live environment after deployment is mandatory.
