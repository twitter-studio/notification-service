# ADR-0007: Relay credential rotation and revocation

Status: Accepted / 2026-11-04

Note (2026-12-24): The relay moved to Swift ([ADR-0017](0017-swift-wasm.md)). Function and file names below are those of the TypeScript version, which is removed. The decisions stand. The code is in `apps/api/Sources/RelayCore`. No request revokes an installation, and the function for it (`revokeInstallation`) is removed. The relay refuses credentials of an account whose installation has `revoked_at` set.

## Context

Sections 3 and 4 of design v1.1 require showing the relay credential (relay secret) for the user's Worker only once and letting the user rotate or revoke it. Rotation requires fresh proof in addition to the account session. Enrollment creates the first credential (ADR-0006).

## Decision

- **Format and storage.** Follow ADR-0006. Prefix 32 random bytes with `tsr_`. Store only the SHA-256 digest in the database and return plaintext only in the creation response.
  - Database functions accept a branded hash type (`BearerTokenHash`, constructed only by `hashBearerToken`). A table CHECK requires 43 Base64URL characters (the encoded SHA-256 format), excluding 47-character plaintext tokens. The same applies to session hashes. The random part alone after stripping the token prefix is also 43 characters, so the branded type provides the primary protection.
- **Validation (`requireRelayCredential`).** Look up the hash of the token in `Authorization: Bearer tsr_…`. Require an unrevoked, unexpired credential for an active account. This alone determines the destination account (ADR-0001).
  - Use a database index for the hash lookup. Even if lookup timing revealed part of the hash, it would be infeasible to recover the original 256-bit random value. We omit constant-time comparison here.
  - Write the last use time (`last_used_at`) at most once per hour. Use `waitUntil` to avoid delaying responses and allow relay delivery even if the write fails. This field helps identify abandoned accounts (ADR-0010) and is inaccessible through the API.
  - ADR-0009 specifies per-account limits for the relay endpoint. Requests from users' Workers originate from Cloudflare IPs, which many users may share. We expect that the per-IP limit (`CLIENT_RATE_LIMITER`) cannot apply unchanged. We have yet to confirm this in documentation or on a deployed Worker. API-003 will check it.
  - Also require an unrevoked installation on the account. Revoking an installation (`revokeInstallation`) revokes the account's credentials in the same batch. A v1 account has only one installation, so after revocation its owner cannot create a session to revoke credentials. The relay returns 401 and the user's Worker informs them.
- **Rotation (`POST /v1/relay-credentials/rotate`).** Require the account session and a signature from the device key (201).
  - Sign `twitter-studio/relay-credential/v1\n<challenge>\n<installation ID>` using a challenge issued for `relay_credential` and the session's installation.
  - In one batch, mark the challenge used, revoke all usable credentials for the account and insert the new one. After consecutive or concurrent rotations only the last credential works.
  - Apply identical conditions to revocation and replacement. If the installation or account becomes inactive between signature verification and the batch, or the hourly issuance cap is exceeded, leave the existing credential unchanged.
  - Allow up to 10 credentials per account per hour, including the one issued at enrollment. Retained rows allow an exact database count. Return 429 (`Retry-After: 3600`) over the cap.
  - Return the new credential ID and secret. Only this response includes the secret.
  - Count after signature verification and allow 5 rotations per installation per minute (`INSTALLATION_RATE_LIMITER`, `relay-credential-rotate:<installation ID>`). Count separately from session renewal and revocation so a leaked session cannot exhaust the rotation quota.
  - The app sends rotations one at a time. With concurrent requests, the first secret returned may already be revoked. If the response is lost, assume the old credential is revoked and rotate again with a new challenge. Reusing a challenge returns 409. Always fetch a new challenge for retries because an hourly-cap 429 consumes the challenge while a per-minute 429 leaves it unused.
- **Revocation (`DELETE /v1/relay-credentials/{id}`).** Require the account session (204).
  - Return the same 404 for another account's credential, a revoked credential or a missing credential.
  - Revocation leaves no usable credential, so the relay returns 401. Rotate to create a new credential and resume use.
  - Allow 5 requests per installation per minute (`relay-credential-revoke:<installation ID>`). Count separately from rotation so the owner can still revoke the old credential through rotation if this quota is exhausted.
- **Cleanup.** Periodically delete credential rows more than 7 days after revocation. Keep them longer than the one-hour issuance counting window.
- **Lost key (ADR-0006).** Re-enroll as a new account without revoking the previous installation. The old credential remains usable and the owner cannot revoke it. If the new installation verifies the same token, the old device row drops out of delivery and an active row is deleted after 30 days (notification-service#14). A device row that never transferred after device replacement remains verified. Sending with the previous credential still reaches the old device. Delete those rows and the previous account after 180 days without use of either the app or the credential (ADR-0010).
- **Expiration.** Omit expiration by default because credentials live in users' Workers and could silently stop notifications when they expire. The table includes an expiration column and validation checks it. Introduce expiration together with a mechanism to notify users in advance.
- The user's Worker never retries a relay 401. After rotation, the user updates the Worker secret (`RELAY_TOKEN`) to the new value (USER-001).

## Alternatives considered

- **Rotate with a session alone.** A leaked one-hour session could create a new secret. A session suffices for revocation because it only removes access.
- **Keep the old credential usable briefly after rotation.** A leaked credential would remain usable even when rotation was intended to stop it immediately. The design also specifies revocation on rotation.
- **Store an HMAC with a server key (pepper).** Recovering 32 random bytes from the hash by exhaustive search is infeasible, so extra key management adds no benefit (ADR-0006).
- **Provide a credential listing endpoint.** A v1 account has only one usable credential. Enrollment and rotation responses return its ID. Add a listing endpoint if needed.

## Consequences

- The app (IOS-001) offers rotation and revocation in settings and shows a rotated secret once.
- The user's Worker (USER-001) informs the user on 401 and skips retries.
- The relay endpoint (API-003) uses `requireRelayCredential` and per-account rate limits. Decide how to count requests that trigger D1 lookups with fake tokens after checking source IPs on a deployed Worker (ADR-0009).
- Before production (QA-001), verify that Workers Logs redacts values in the `Authorization` header. Workers Tail documentation states that headers whose names contain "auth" are redacted by default but warns that the heuristic can fail.
