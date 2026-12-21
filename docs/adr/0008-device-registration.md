# ADR-0008: Device registration and proof of token possession

Status: Accepted / 2026-11-04

## Context

Section 4 of design v1.1 requires `PUT /v1/devices/{id}` to register or replace the APNs token and environment using an account session and installation signature, and `DELETE /v1/devices/{id}` to disable delivery using an account session. ADR-0004 requires proof of token possession before delivery and leaves the verification method to API-002. Tokens are not secrets (ADR-0001). Knowing a token must never be enough to register and take notifications away from the real device.

## Decision

### Registration (`PUT /v1/devices/{id}`)

- Use the installation ID as `{id}`. Each v1 installation has one device, so the app already knows the ID. Return 404 for any ID outside the session's installation, regardless of whether it exists.
- Require the account session and a device key signature (200).
  - Sign `twitter-studio/device/v1\n<challenge>\n<installation ID>\n<environment>\n<topic>\n<token>\n<enabled>`. Use lowercase hexadecimal for the token. Encode `enabled` as `true`, `false` or an empty string when omitted. Issue the challenge for the `device` purpose. A session alone cannot change the token, environment or settings.
  - Mark the challenge used in the same batch that writes the device row. A second use returns 409.
- Accept both `sandbox` and `production` environments. Development builds use sandbox. Accept only topics (Bundle IDs) listed in `APNS_TOPICS`, a comma-separated setting in `wrangler.jsonc` vars. Return 422 for other topics.
- Bind the token to the device row during encryption and store it with its fingerprint per ADR-0005.
- The optional `enabled` field turns notifications on with `true` and off with `false`. Omission preserves the current setting. The app resubmits the token on every launch, so token changes must respect a user's decision to disable notifications.
- Return the device ID, state, verification status and whether a verification push was sent.

### Proof of token possession

- If the registered device is unverified, generate a verification code (`tsv_` plus 32 random bytes) and push it to the device.
  - Store the SHA-256 digest of the code in `device_verifications` alongside the target token details from this request (fingerprint, environment and topic) and a 10-minute expiration. Keep one record per device, replacing it on resend.
  - Create a record only while the device row still has that token and remains unverified. Send the push only after creating the record. Copying values from the row would allow concurrent registrations for tokens A and B on the same installation to create a record using B's values and send the code to A. The holder of A could return the code to verify B and divert notifications from B's real device. The security review reproduced this with concurrent requests alone.
- The app returns the received code through `POST /v1/devices/{id}/verification` using an account session. We add this endpoint because the design's API list omits it.
  - `markDeviceVerified` requires the code hash to match an unexpired record, its token to match the current device and the device to belong to an active installation on the caller's account. Check these conditions in the write statement. The function requires the record as proof.
  - Clear verification on other rows verified for the same token (ownership transfer in ADR-0004). Only the token holder's device receives the push. Someone who merely knows the token cannot receive the code or claim ownership.
  - Codes are single-use. Delete a matching record whether or not verification succeeds. Return 422 for an incorrect code, an expired code or one issued before a token change.
- APNs delivery (APNS-002) and the app (IOS-001) will determine the verification push format, including whether to use a background push or a notification extension and which key carries the code. iOS may delay or drop background pushes. If one never arrives, the app registers the same token again to request a new code.
- Until APNs delivery is implemented, skip the verification push (`verification_sent: false`). The device remains unverified and receives no notifications.

### Disabling delivery (`DELETE /v1/devices/{id}`)

- Use the account session (204). Set the device state to `disabled_by_user`. Return 404 if the device is missing or outside the session's installation.

### Rate limits

- **Registration.** Allow 5 requests per installation per minute (`INSTALLATION_RATE_LIMITER`, `device:<installation ID>`). Count after signature verification.
- **Verification pushes.** Allow 10 per token per minute (`TOKEN_RATE_LIMITER`). Count across accounts because anyone who knows the token can trigger these pushes from any account.
  - Count only actual push attempts. Exclude re-registration of verified devices and registrations that turn notifications back on. When over quota, skip the push and allow registration (`verification_sent: false`). This prevents other people from forcing a 429 on the owner's registration.
  - The registration limit caps one installation at 5 pushes to a token, so a single installation cannot exhaust all 10. Several accounts could exhaust the quota and delay the owner's push. The owner can register again later. Check capacity before writing the verification record so re-registration while at capacity leaves an already delivered code intact.
  - Limits apply per Cloudflare location, so the volume someone can send to another person's token scales with the number of locations used. This is sufficient while enrollment requires invitations. When opening enrollment (AUTH-003), consider an hourly per-token database cap.
  - Use a short hash of the fingerprint as the rate-limit key to avoid exposing the fingerprint itself.
- **Verification.** Count per session (`device-verification:<session ID>`). Repeated incorrect codes from a leaked session cannot block verification from the owner's other sessions. If the current session leaks, its verification can still be blocked. On a verification 429, the app renews the session before retrying (IOS-001).
- **Disabling delivery.** Count per installation (`device-disable:<installation ID>`). A leaked session can disable notifications by design. The app compares `state` in the registration response with the user's settings and informs the user of any mismatch (IOS-001).

### Deletion

- Periodically remove expired verification records after the clock skew allowance, as with used challenges.
- When revoking an installation or deleting an account, delete verification records before device rows because foreign keys have no CASCADE action (ADR-0004).

## Alternatives considered

- **Use a server-assigned device ID as `{id}`.** The app would need to remember both device and installation IDs. The installation ID suffices for the one-to-one relationship in v1.
- **Start delivery on registration alone.** Tokens are not secrets. Anyone who knew a token could register and take notifications away from the genuine device.
- **Accept the app's signature as proof of token possession.** A signature proves key possession. It cannot prove that pushes to a token reach the signer's device.
- **Store codes in plaintext.** A database leak could let someone verify another person's device before the code expires.

## Consequences

- APNs delivery (APNS-002) implements `DeviceVerificationSender` and passes it to `createApp`.
  - Include the target installation or device ID in the push. The app ignores codes addressed to others so unsolicited codes cannot consume its verification quota.
  - Keep codes out of visible notification text to prevent attempts to trick people into reading and returning codes. The sender never logs tokens or codes.
- The app (IOS-001) signs the message above to register, receives the verification push and returns the code. It submits the token again at each launch.
- Verification is mandatory before notification delivery. Until APNS-002 is ready, no devices receive notifications, even in production.

## APNS-002 implementation

The background push in [ADR-0011](0011-apns-delivery.md) carries `verification.device_id` and `verification.code`. Use priority 5 and a 10-minute expiration matching the code. Skip delayed retries. If the push never arrives, the app re-registers the same token.
