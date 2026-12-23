# ADR-0005: APNs device token encryption and fingerprints

Status: Accepted / 2026-11-04

Note (2026-12-24): The relay moved to Swift ([ADR-0017](0017-swift-wasm.md)). Function and file names below are those of the TypeScript version, which is removed. The decisions stand. The code is in `apps/api/Sources/RelayCore`.

## Context

Section 3 of design v1.1 requires encrypting APNs device tokens at rest with keys managed as Cloudflare secrets and rotating them using versioned key IDs. Enforcing token uniqueness in the database (ADR-0004) also requires a comparable value that avoids storing plaintext. The DB-001 security review (notification-service#13) identified problems with key rotation, accidental fingerprint key substitution and binding ciphertext to database rows. These findings informed the following design.

## Decision

- **Encryption.** Use AES-256-GCM (Web Crypto).
  - Generate a fresh random 12-byte IV each time.
  - Include the purpose, version, key ID and device row identity (installation, environment and topic) in the additional authenticated data. Ciphertext copied to another database row cannot be decrypted there. Each installation has one row, updated in place when the token changes.
  - Encode ciphertext as `v1.<key ID>.<IV>.<ciphertext>` (Base64URL). On read, validate the format (12-byte IV and no extra characters), the decrypted token format and the match with the row's fingerprint.
- **Fingerprint.** Use HMAC-SHA256 with the secret `DEVICE_TOKEN_FINGERPRINT_KEY`. Version the format as `f1.<HMAC>`. Reject a fingerprint key equal to an encryption key.
- **Keyring and key check values**
  - Store encryption keys as JSON in the `DEVICE_TOKEN_KEYS` secret (`{"current":"<key ID>","keys":{"<key ID>":"<32 bytes in Base64>"}}`). Use the current key for new ciphertext. Use all other keys only for decryption.
  - Store a key check value (KCV) for each key in the non-secret `DEVICE_TOKEN_KEY_CHECKS` setting (vars in `wrangler.jsonc`). Take the first 8 bytes of SHA-256(`twitter-studio/key-check/v1` ‖ key). Compare on key load and fail on mismatch. Secrets cannot be read back, so each rotation requires re-entering the old keys. This check prevents a typo from silently making old ciphertext unreadable. Generate values with `apps/api/scripts/key-check.mjs`.
- **Token format.** Accept only hexadecimal tokens representing 16–128 bytes. Normalize to lowercase before encrypting and fingerprinting. Apple specifies no fixed token length.
- **Keep plaintext out of the database**
  - Accept ciphertext and fingerprints as branded types (`DeviceTokenCiphertext` and `DeviceTokenFingerprint`). Construct them only through `sealDeviceToken`.
  - Add database CHECK constraints on their formats (`v[0-9]*.*` and `f[0-9]*.*`).
- **Logging.** Keep tokens, keys, ciphertext and fingerprints out of logs, error messages and telemetry (design §§3 and 9). Distinguish errors only by type (`name`).
  - An invalid token supplied by a device raises `InvalidDeviceTokenError` (422).
  - Misconfigured keys raise `DeviceTokenKeyError` (500).
  - Unreadable database ciphertext raises `DeviceTokenCiphertextError` (500).
- **Acceptance record cleanup**
  - Keep records for 7 days. Run Cron daily at 18:17 UTC (03:17 Japan time). Delete older records in batches of 1,000, up to 45 batches per run to stay within the D1 query limit per invocation (ADR-0009). Log `capped: true` when the run reaches the limit. If this persists, move to a paid plan and increase the number of batches.
  - Use only server time for acceptance timestamps.
  - Reject retries (replays) of events older than 7 days by checking event freshness at intake (ADR-0009). Set the cutoff to the retention period minus clock skew and the Cron interval. Reject future timestamps too. The sender (USER-001) must finish retries within that window.

## Alternatives considered

- **Store the key ID in a column.** It could drift from the ciphertext. Embedding the ID makes one value sufficient for decryption.
- **Use only a purpose string as additional authenticated data.** Someone with write access to D1 but no Worker secrets, for example through a leaked D1 edit token, could cause delivery to a different device by copying ciphertext across rows.
- **Use unkeyed SHA-256 for fingerprints.** A leaked fingerprint could be matched against a known token.
- **Reuse one key for encryption and fingerprints.** Rotating either would change both.
- **Omit key check values.** A mistyped key would still import if it had the correct 32-byte format. Old ciphertext could become unreadable without detection.

## Consequences

- **Two-stage encryption key rotation**
  1. Add the new key's check value to `DEVICE_TOKEN_KEY_CHECKS` (vars), deploy and wait for full propagation. Key loading ignores check values without corresponding secret keys.
  2. Add the new key to `keys` in `DEVICE_TOKEN_KEYS` (`wrangler secret put`), keeping the old key current. `wrangler secret put` rolls out immediately everywhere. Publishing the secret before its check value would make every key load fail and halt all registration and delivery.
  3. After every version has the new key, make it current. Old and new versions serve requests concurrently during a gradual deployment. Switching the current key in the same step would leave old versions unable to read new ciphertext.
  - Never roll back to a version missing the new key (before step 2). It cannot read ciphertext made with the new key.
  - Retain an old key until no ciphertext uses it. Count rows with `SELECT count(*) FROM devices WHERE apns_token_ciphertext LIKE 'v1.<key ID>.%'`. Add re-encryption when needed.
  - Limit each key to roughly 2^32 encryptions with random-IV AES-GCM. Keep at most a few dozen old keys because each secret is limited to 5 KB.
  - Pass keys directly from a password manager or similar tool to `scripts/key-check.mjs` and `wrangler secret put` without writing values to files.
- **Fingerprint key rotation.** The database unique index and device matching depend on this key. Rotation would require decrypting and recomputing fingerprints for every device. For now, keep the key fixed. The key check value detects accidental substitution at startup when loading keys.
- Store local secret values in `.dev.vars` (never commit it) and put only names in `.dev.vars.example`. For tests, supply dedicated test keys and check values in `vitest.config.ts`.
- A separate issue will determine when to remove ciphertext for unused devices, including devices invalidated by APNs or disabled by users.

## App Attest receipt retention

[ADR-0014](0014-app-attest.md) uses the same encryption keyring with a distinct AAD purpose. Before deleting a key, count both old APNs token ciphertexts and `installation_attestations.receipt_ciphertext` values starting with `ar1.<key ID>.`. Keep any key with remaining rows.
