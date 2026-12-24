# ADR-0014: Enrollment and session renewal with App Attest

Status: Accepted / 2026-11-04 (verified on a physical device in the sandbox)

Note (2026-12-24): The relay moved to Swift ([ADR-0017](0017-swift-wasm.md)) and verifies App Attest with appattest-swift. cborg, PKI.js, and ASN1.js now only build the made-up proofs of the tests. ADR-0017 lists where the verification differs.

## Context

AUTH-003 binds Apple verification to enrollment, which previously required only an invitation code. Keep the Secure Enclave installation key and prove the same request with the App Attest key. Never downgrade a verified enrollment to invitation-only authentication.

## Decision

- For enrollment and session renewal, `app_attest` contains `kind` (attestation or assertion), a 32-byte `key_id` and CBOR `data`. Use the existing canonical Base64URL encoding for bytes. Use the UTF-8 signed message from ADR-0006 as clientData and its SHA-256 as the clientDataHash sent to Apple. Bind both proofs to the same challenge, purpose and installation key or ID.
- Use cborg for CBOR, PKI.js / ASN1.js for ASN.1, X.509 and CMS, and Workers Web Crypto for cryptographic operations. The Swift version uses appattest-swift and a fork of swift-asn1 instead of these libraries ([ADR-0017](0017-swift-wasm.md) lists the differences). Pin versions released at least 3 days earlier. Pin Apple's App Attestation Root and Apple Root CA G3 as public constants in code. Reject trust anchors from requests or environment variables. Never fetch external URLs such as AIA or OCSP during verification.
- Verify attestation certificate signatures, validity periods, CA constraints and the chain to the pinned root. Match the nonce extension, P-256 public key, key ID, credential ID and COSE key. Also validate the RP ID, initial counter of 0, AAGUID and distribution category. Allow category 3 in development and only TestFlight (2) and App Store (4) in production. Reject Enterprise, ad hoc and other distribution methods.
- Apple's official validation guide attestation sample had flags `0x40` with the ED bit clear despite including extensions, confirmed by parsing the public CBOR on 2026-11-04. An iPhone 16 running iOS 27.3 that day produced an assertion with `0xc0` and Apple extensions directly after the 37-byte header. Determine the structure by operation. The AT bit alone is insufficient. Always parse and validate extensions regardless of the ED bit. Allow `0x40/0xc0` for attestations and `0x00/0x80/0xc0` for assertions. Reject all other values. Always verify the RP ID, distribution category, signature and increasing counter.
- Independently verify the receipt's CMS signature and chain to Apple Root CA G3. Check App ID, attested key, ATTEST and issuance within 5 minutes, allowing 1 minute of future skew. Require the signing certificate to include Apple's App Attest receipt OID `1.2.840.113635.100.12.15`. This service policy restricts signing purpose based on an inference from Apple's public example. We also confirmed it during initial attestation on a physical development device.
- Store the initial verification result in `installation_attestations` and set `installations.attestation_state=verified`. Keep key IDs unique across installations. Encrypt the receipt with the current AES-GCM key in `DEVICE_TOKEN_KEYS`. Use a distinct purpose, format `ar1`, encryption key ID and App Attest key ID as AAD. Never log plaintext, ciphertext, encryption key IDs, certificates or App Attest key IDs.
- During rotation count both APNs token rows and receipt rows beginning with `ar1.<key ID>.`. Retain old encryption keys while old receipts remain. A receipt copied to another purpose or key ID cannot be decrypted. Delete receipt rows on explicit account deletion and after 180 days of inactivity. Retain rows for revoked installations through the existing retention period.
- Follow Apple's procedure for the assertion signature input, `nonce = SHA256(authenticatorData || SHA256(clientData))`. Pass the nonce to Web Crypto ECDSA-SHA256. Reject signatures made by passing the concatenated data directly.
- For verified enrollments, require an assertion from the same App Attest key on re-enrollment and session renewal. Validate RP ID, distribution category, signature and increasing counter. In one D1 batch, consume the challenge, compare and swap the counter and create the session. Gate session creation on `changes()=1` immediately after the counter update. Only one concurrent request with the same counter succeeds. On first promotion to verified, delete old unverified sessions.
- If an App Attest key returns invalidKey, replace it using initial attestation for a new key and a signature from the existing installation key. Require a new key ID. In one batch, compare and swap the old key ID, update the receipt, reset the counter to 0 and discard old sessions. Never skip App Attest verification or replace a key using an invitation alone.
- Re-enrollment of a verified installation updates only that installation. Even if deletion races with the read, an assertion alone must never create a new pending enrollment.
- When enrollment requires initial attestation or an assertion uses a key different from the stored key ID, verify the installation key signature before returning 428. If the connection drops after App Attest succeeds, the client first attempts recovery with an assertion from the same key. Repeat initial attestation only after confirming that the server lacks the registration.
- Raise the body size limit to 96 KiB for enrollment and 16 KiB for session renewal only. Keep other APIs at 4 KiB. Limit decoded attestations to 64 KiB and assertions to 8 KiB. Return fixed errors without input details.

## Development, unsupported environments and rollout

`APP_ATTEST_POLICY` specifies mode, appId and environment. Fail closed on invalid configuration. Ignore build numbers so app updates alone require no Worker redeployment.

- `invite_only` is the sandbox rollout mode. Enrollment also requires a valid invitation code. Environments unable to produce proof, such as Simulator, may enroll as pending. Never fall back to the invitation code on invalid proof. Verified enrollments cannot omit proof.
- `required` is the public mode. Require verified enrollment without an invitation code. Reject enrollment from Simulator, unsupported devices or during an Apple outage, except with [DeviceCheck](#devicecheck-for-mac-2026-12-24). Reject existing pending bearer tokens too. Promote pending installations through session renewal with initial attestation. Never trust a client's `not_supported` claim.
- Keep keys separate by environment. The App ID prefix may differ from the Team ID. Check the [Tweetbox App ID](0016-tweetbox.md) against Apple Developer and the signed app's entitlement.
- On iOS, store the App Attest key ID with the installation key in Keychain using ThisDeviceOnly. Serialize requests to preserve assertion generation and transmission order. On Apple's serverUnavailable, retry with the same key and clientDataHash. Avoid regenerating keys per request. Treat a reinstall as a new identity.
- Exclude fraud metric retrieval and refresh. Sending receipts to Apple requires a separate operational decision. Never reuse the current topic-specific APNs key.

## DeviceCheck for Mac (2026-12-24)

App Attest does not exist on Mac. `DCAppAttestService.isSupported` is always false there, and no entitlement changes that. With `required`, the macOS app could therefore never enroll. The owner decided to accept DeviceCheck as another proof for enrollment.

- The app sends `device_check_token`, a new token of `DCDevice` in Base64URL, only with an enrollment without `app_attest`. The relay asks Apple's `validate_device_token` about it, after it has checked the challenge and the installation key signature.
- **This weakens the requirement for every platform.** A token does not say whether it comes from a Mac or an iPhone, so whoever can obtain one can enroll without App Attest. Apple confirms only that the token comes from an app of the team on an Apple device. The token is not bound to the challenge or the installation key either, so a stolen, unused token enrolls another key.
- App Attest limits enrollment by scripts, which would exhaust the D1 quota for everyone (ADR-0009). A token for each enrollment and the existing rate limits still serve that purpose. DeviceCheck gives no protection beyond it. Proof of owning an APNs token does not depend on either (ADR-0008).
- A token enrolls once. Record its SHA-256 as `dc1.<hash>` in `used_challenges`, in the batch that creates the account. Apple calls tokens single-use but validates them again for an unstated time, so keep the hash for 7 days. A token that stays valid longer could enroll again, and so could one whose bytes can be changed without Apple noticing. Apple documents neither. Check with a real token that Apple refuses one with an extra byte.
- Store `attestation_state=device_check`. Later sessions need only the signature of the installation key, so existing Macs keep working while Apple or the key is unavailable.
- Never accept DeviceCheck for an installation that has an App Attest key. An invalid App Attest proof fails without looking at the token. App Attest can replace DeviceCheck.
- `DEVICE_CHECK_KEY` is a Cloudflare secret with exactly `key_id`, `team_id` and `private_key`. Use a key for DeviceCheck only, not the APNs key. **Without the secret, enrollment with DeviceCheck is off** and everything else is unchanged. Deleting it is the way to stop such enrollments.
- Return 401 if Apple refuses the token (400), and 503 for every other answer than 200, for a timeout of 10 seconds, and for an unusable key. Log only Apple's status. `invite_only` never falls back to the invitation after a refused token.
- Only the limit per client address bounds the requests to Apple, 20 per minute. Many sources could therefore make Apple throttle the key. New Macs would then get 503, and nothing else would change.
- `policy.environment` selects Apple's development or production host. Apple does not document which builds belong to which. We assume development signing for the first and TestFlight and the App Store for the second. This needs a check with real builds.

Rejected alternatives: keeping an invitation code for Macs would bring back a shared secret in production. AppTransaction of StoreKit gives a signature that can be copied to other installations.

## Verification and deployment gates

Generate synthetic CAs and keys at test time and verify actual certificate, CMS and assertion signatures in workerd. Test fake CAs, tampering, challenge, App ID and environment mismatches, expiration, counter reuse, concurrent updates and account deletion. Synthetic fixtures cannot establish compatibility with physical Apple devices.

On 2026-12-21 the owner retired the combined invitation and App Attest policy after device verification. TestFlight uses the same App Attest requirements and [operational switches](0015-public-notification-controls.md) as other production builds. Obtain owner approval before changing Apple capabilities or profiles, migrating D1 or deploying a Worker. Retain automatic signing. Obtain separate approval before deploying to production.

## References (checked 2026-11-04)

- [Validating apps that connect to your server](https://developer.apple.com/documentation/devicecheck/validating-apps-that-connect-to-your-server)
- [Establishing your app’s integrity](https://developer.apple.com/documentation/devicecheck/establishing-your-app-s-integrity)
- [Assessing fraud risk](https://developer.apple.com/documentation/devicecheck/assessing-fraud-risk)
- [Attestation object validation guide](https://developer.apple.com/documentation/devicecheck/attestation-object-validation-guide)
- [Apple Private PKI](https://www.apple.com/certificateauthority/private/)

- [appattest-swift assertion verification (df0d85a)](https://github.com/zunda-pixel/appattest-swift/blob/df0d85a46f091c4b0affb6d1ee1e9b4cfc75ad1e/Sources/AppAttest/VerifyAssertion.swift) confirmed the implementation passes the nonce as Data to P256 signature verification.
- [Assertion structure in the same version](https://github.com/zunda-pixel/appattest-swift/blob/df0d85a46f091c4b0affb6d1ee1e9b4cfc75ad1e/Sources/AppAttest/Assertion.swift) confirmed handling of the AT flag and offset 37 on iOS 27.
