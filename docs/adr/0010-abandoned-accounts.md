# ADR-0010: Delete abandoned accounts

Status: Accepted / 2026-11-04

Note (2026-12-24): The relay moved to Swift ([ADR-0017](0017-swift-wasm.md)). Function and file names below are those of the TypeScript version, which is removed. The decisions stand. The code is in `apps/api/Sources/RelayCore`.

## Context

When users lose a key after deleting the app or replacing a device, they enroll again with a new key and account (ADR-0006). The previous account remains inaccessible to its owner but retains an unrevoked relay credential (ADR-0007), an installation row (public key) and a device row (encrypted token and fingerprint). Cleanup removes invalidated and unverified unused device rows after 30 days (ADR-0004, notification-service#14). User-disabled rows and verified rows that never transferred on device replacement remain. Section 3 of the design calls for D1 deletion and retention policies and time-based cleanup (notification-service#20).

## Decision

- **Last use.** Set `last_used_at` on the installation at enrollment. When creating sessions (hourly during app use), update it at most once a day.
- **Abandoned accounts.** An active account qualifies after 180 days without either of the following forms of activity.
  - The app uses an installation (`installations.last_used_at`). For revoked installations, count revocation time as use to maintain the 403 on re-enrollment with a revoked key for 180 days after revocation (ADR-0006).
  - An unrevoked relay credential is used (`relay_credentials.last_used_at`, updated by the relay at most hourly, ADR-0007) and the account has a device eligible for delivery (verified and active).
    - Count verified devices invalidated by APNs as eligible until device cleanup removes them after 30 days (ADR-0004). A server misconfiguration such as mixing up sandbox and production can also trigger invalidation. Avoid deleting the user that night.
    - Preserve accounts of users who receive notifications without opening the app. Their Worker uses the credential and they have an eligible device.
    - Ignore credential activity without an eligible device. This prevents indefinite retention when a Worker keeps an old credential after key loss or someone uses a leaked credential.
  - Device row existence alone cannot decide inactivity. Disabled rows and rows that never transferred after key loss would otherwise keep accounts indefinitely.
  - Because installation use is recorded only daily and credential use only hourly, actual deletion occurs after 179–180 days.
- **What to remove.** Delete the same records as `deleteAccountFromInstallation` (acceptance records, daily counters, device verification records, devices, relay credentials, sessions, installation attestations and installations). Keep the account row as `deleted`. Remove device rows regardless of state.
  - In one batch, first mark the account with `deleted` and this cleanup's timestamp. Recheck inactivity in that statement. Delete children only if that marker was set. This protects accounts used by the app between discovery and deletion.
- **Scheduled cleanup (Cron).** Use a separate invocation at minute 47 of the Cron expression (ADR-0009). Scan in batches of 20, resuming by rowid. Delete one account at a time, up to 40 daily. Stay within 45 D1 queries per invocation (free plan limit of 50).
  - Log a failure with the account ID (a random, non-secret UUID) and continue. Otherwise the same failing account could halt cleanup every day and block later accounts. A run of 40 or more persistent failures at the front would still block later accounts, which we consider highly unlikely.
  - Discovery reads 2–6 rows per account. Accounts using the app take 2 rows and those retained through a credential and device take about 6 (D1 estimates in ADR-0009).
- **App behavior.** A deleted account cannot renew a session (401) and must re-enroll. The user must put a new relay credential in the Worker. IOS-001 will guide users through re-enrollment.

## Alternatives considered

- **Require no device rows.** Remaining rows would keep accounts alive and the accounts would keep those rows alive.
- **Use a short window such as 30 days.** This would delete infrequent app users.
- **Delete the account row too.** References such as account IDs in logs would become untraceable. Remove secrets and device information and retain a `deleted` row, consistent with ADR-0001 §5 and `deleteAccountFromInstallation`.

## Consequences

- After key loss, an old account without an eligible device disappears after 180 days regardless of whether the Worker credential changed. If an old device remains verified because it never transferred on replacement and the old credential keeps sending, the account remains in use. Notifications still reach the previous device. Removing that device and receiving APNs invalidation eventually leaves no eligible device.
- Users who disabled notifications (`disabled_by_user`) lack an eligible device. After 180 days without opening the app their account is deleted even if the Worker keeps sending. Re-enabling notifications requires opening the app and re-enrolling at that point.
- The app (IOS-001) prompts for re-enrollment on a session renewal 401.
