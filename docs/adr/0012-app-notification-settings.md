# ADR-0012: In-app notification settings, account deletion and test notifications

- Status: Accepted
- Date: 2026-11-04
- Related: notification-service#24, tweetbox#366, ADR-0006 through ADR-0011

## Context

IOS-001 requires notification settings that survive a restart, deletion of the notification account and a way for users to test delivery themselves. Device registration and relay credential endpoints alone cannot support these operations. We avoid extracting device tokens or relay secrets from the app to test on a user's behalf.

## Decision

Every endpoint requires an account session. Derive the account and installation from the session. Never accept a destination in the body.

| Endpoint                    | Success | Behavior                                                                                                                                                                  |
| --------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GET /v1/settings            | 200     | Return the current installation's device (ID, enabled state and verification status) and the current relay credential ID and expiration. Return null for missing entries. |
| DELETE /v1/account          | 204     | Delete secrets and device information for the caller's notification account. Require a fresh, purpose-specific signature.                                                 |
| POST /v1/notifications/test | 200     | Send a fixed generic notification to the caller's active, verified device. A sent or queued response cannot guarantee on-screen delivery.                                 |

### Settings

Never select or return APNs tokens, ciphertext, fingerprints, credential secrets or hashes, or session tokens. Return null for revoked or expired relay credentials. Set no-store as on other /v1 responses.

### Deletion

Use a single-use, five-minute challenge with `purpose: delete_account`. Sign the following lines with the device P-256 key, separating them with newlines and omitting the trailing newline.

1. `twitter-studio/delete-account/v1`
2. The challenge
3. The session's installation ID

Reject challenges for other purposes, signatures from other keys and signatures for other installations. After signature verification, apply a limit of 5 requests per minute per installation under `account-delete:`.

Consume the challenge, recheck that the caller still owns an active installation and delete the account in a single D1 batch. Mark the account deleted before removing children. A revoked installation cannot delete an account. Remaining children of an already deleted account may be cleaned up. Delete devices, verification records, relay credentials, sessions, acceptance records, daily counters and installations. Retain the deleted account row with its deletion time and the expiring used challenge. Scope all changes by account ID to protect other accounts.

After the response, sessions and relay credentials are invalid. The retry queue finds no active installation or device and skips delivery. Notifications already passed to APNs cannot be recalled. The app clears account information from Keychain after successful deletion. The same device signing key can be used for an explicit new invitation enrollment to create another notification account. Leave the X account and authentication untouched.

### Test notifications

Count 5 requests per minute per installation under `test-notification:`. Return 409 without sending for a missing, unverified, disabled or APNs-invalidated device. Only when the device can receive a notification, consume one event from the shared UTC daily relay quota (1,000 per account). This prevents test notifications from bypassing relay cost limits. Create no separate Worker or additional credentials.

Use the fixed `loc-key: You have a new notification.`, sound: default and event_type: test. Reject custom bodies, URLs and tweet IDs. Keep test off the regular relay event allowlist. Use the existing APNs adapter and apply the usual matching conditions for invalid-token responses. Return 503 with Retry-After: 60 on delivery failure. If APNs received the notification but the response was lost, retrying may produce duplicates.

Store the source of authorization separately for retries. Relay jobs carry the accepted credential ID. Test jobs carry the session's installation ID. Credential revocation or expiration stops relay jobs. Installation revocation or account deletion stops test jobs. Both recheck device ownership, verification and active state plus the registration fingerprint, environment and topic. Revoking only a relay credential leaves in-app test notifications available.

## Verification

Use workerd to test authentication, secret-free settings, signatures, challenge purposes and replay, rejection of authentication after deletion, preservation of other accounts, rejection of unverified, disabled or invalidated devices, rate limits, shared daily usage and retry cancellation. Regenerate OpenAPI before generating the iOS client. Record on-device display, tap behavior and deletion checks separately from automated tests.

## Initial sandbox deployment requirements

This queue format change omits legacy conversion in line with the pre-release rule against migrating prior storage formats. The previous adapter was used only for possession verification without the queue. No user's Worker had connected yet.

On 2026-11-04 the pre-deployment queue metrics were backlog_count: 0, backlog_bytes: 0 and oldest_message_timestamp_ms: 0. These metrics are best-effort, so also confirm that relaying has yet to start. Check again immediately before deployment and stop if any messages are pending. After users connect, decide how to handle queued notifications before changing the format.

[Cloudflare Queue metrics](https://developers.cloudflare.com/api/resources/queues/methods/get_metrics/)
