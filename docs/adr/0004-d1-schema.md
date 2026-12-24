# ADR-0004: Changes to the D1 schema proposed in §3 of the design

Status: Accepted / 2026-11-04

Note (2026-12-24): The relay moved to Swift ([ADR-0017](0017-swift-wasm.md)). Function and file names below are those of the TypeScript version, which is removed. The decisions stand. The code is in `apps/api/Sources/RelayCore`. No request revokes an installation, and the function for it (`revokeInstallation`) is removed with the other queries. The relay only reads `revoked_at`.

## Context

Section 3 of design v1.1 proposes a D1 schema. Two rounds of review for DB-001 (notification-service#12) exposed problems in the proposal and our first revisions.

- Storing times as `CURRENT_TIMESTAMP` strings produces incorrect expiration checks when compared lexically with the app's ISO 8601 timestamps.
- A matching token alone could allow a device registration to take over another account's device. Anyone who knew an unregistered token could register it first.
- Registering again could reactivate a device the user disabled.
- Retrying enrollment could create two accounts.
- With `ON DELETE CASCADE`, a D1 migration that rebuilds a parent table (`DROP TABLE`) deletes all child rows.

## Decision

- **Timestamps.** Store integer Unix milliseconds (Drizzle's `timestamp_ms`). Supply times from the application. Limit defaults to second precision to avoid depending on `unixepoch('subsec')` (SQLite 3.42 or later).
- **Foreign keys.** Keep `ON DELETE` at NO ACTION. Avoid CASCADE. In one batch, `deleteAccountFromInstallation` marks the account as `deleted` and removes its dependent rows in foreign key order. Retain the account row.
- **Installations**
  - Make `public_key` unique. When enrollment repeats with the same public key and the account is active, return the existing record.
  - Allow one active installation per account using a partial unique index.
  - On revocation, delete the device row as well to release the token (`revokeInstallation`).
  - Store only `pending`, `verified` and `device_check` in `attestation_state`. `device_check` is for Macs, which have no App Attest. Other unsupported devices receive no separate state. [ADR-0014](0014-app-attest.md) defines the enrollment policy.
- **Enrollment.** Create the account, installation and relay credential in a single batch (design §3, step 3).
- **Devices**
  - Allow one device per installation. Update the same row when the token changes.
  - Track `active`, `disabled_by_user` and `invalidated` separately. Re-registration leaves a `disabled_by_user` device disabled and reactivates an `invalidated` device.
  - Store the time of proof of token possession (`verified_at`). Deliver only to verified devices. Clear the timestamp when the token changes. ADR-0008 describes verification by sending a code in a push and having the app return it.
  - Check installation ownership and status in the same statement that writes the registration. Leave other installations' rows untouched.
  - Enforce token uniqueness only for verified rows with a partial unique index. Allow any number of unverified registrations and send to none of them.
  - Transfer ownership at verification. In one batch, the verifying party (an active installation belonging to the caller's account) clears verification on other rows verified for the same token and records verification on its own row. Verification requires receiving a push at that token (ADR-0008), so knowing the token alone cannot transfer ownership.
  - The function that records verification checks the verification record (code hash, fingerprint, environment, topic and expiration) and writes only if its token matches the current device. Calling this function transfers ownership, so its interface requires the record as proof. Rate limits also apply per token fingerprint (ADR-0008).
  - On an invalid-token response from APNs, disable the device only if the fingerprint still matches the token used for that send. This protects a replacement token registered in the meantime.
- **Acceptance records.** If delivery fails after acceptance, delete the record (`releaseEvent`) so the sender can retry. Keep records longer than the sender's retry window. ADR-0009 covers retries during processing. Store a state on the record, return 409 while processing and allow takeover of stalled work after 2 minutes.
- **Unused device rows** (notification-service#14). Periodic cleanup removes the following rows and their verification records to avoid retaining unused encrypted tokens and fingerprints.
  - Remove devices invalidated by APNs (`invalidated`) after 30 days without updates. Keep them briefly because the same installation can reactivate them by registering again.
  - Remove active devices without proof of token possession after 30 days without updates. Examples include a missed verification push, ownership transferred to another installation or registration by someone who only knew the token. The app registers on each launch, so devices in use receive updates.
  - Keep devices disabled by the user (`disabled_by_user`). Deletion would create a new active row on registration at the next launch and undo the user's choice. Revoking the installation or deleting the account removes these rows. When a lost key leaves an installation inaccessible, delete its row with the account after 180 days of inactivity (ADR-0010).
  - Deleting a verified row also removes it from the unique fingerprint index.
  - Use `updated_at` to measure inactivity. Registration, verification, transfer, disabling, reactivation and APNs invalidation update `updated_at`. Creating a verification record (`createDeviceVerification`) leaves it unchanged because that happens only immediately after registration.
  - Resume scans at the next rowid between batches. Indexes on status or time would add writes on every launch, so omit them. Each cleanup reads roughly one pass over the device rows. See ADR-0009 for D1 read estimates.

## Alternatives considered

- **Standardize on ISO 8601 strings.** Raw SQL comparisons with `CURRENT_TIMESTAMP` would still be incorrect. Enforcing the format in the database would require a long CHECK constraint.
- **Transfer a token to the last installation to register it.** Anyone who knows the token could take over another person's device.
- **Bind a token to the first installation to register it.** Someone who registers first could permanently block the real device.
- **Release tokens from unverified or unused rows at registration.** Someone who knows the token could repeatedly register to block verification on the real device and erase the user's disabled setting. An existing verified row would also prevent the real device from taking over.
- **Represent device state with a single `enabled` flag.** This loses the distinction between a user disabling a device and APNs invalidating it.
- **Use cascading foreign keys.** Rebuilding a parent table during migration would delete every child row in production. `PRAGMA defer_foreign_keys` delays constraint checks but leaves CASCADE deletions in effect.

## Consequences

- When rebuilding a parent table in D1, drizzle-kit's generated `PRAGMA foreign_keys` has no effect because D1 keeps checking foreign keys inside the transaction. Only in this case, add `PRAGMA defer_foreign_keys = on` at the start of the generated SQL and `PRAGMA defer_foreign_keys = off` at the end. Remove every intervening `PRAGMA foreign_keys` line. SQLite keeps counting deferred violations until deferral is turned off, and `DROP TABLE` counts violations because it deletes parent rows. Omitting the final off causes commit to fail with only `internal error` from D1. NO ACTION foreign keys preserve the rows (AGENTS.md).
- Tests in `apps/api/test/db/migrations.test.ts` confirm that data inserted under schema 0000 survives later migrations and use `PRAGMA foreign_key_check` to check for orphaned rows.
- CI runs `drizzle-kit generate` to check that `schema.ts` and migrations stay in sync.
- Deliver alerts only to devices with proof of token possession recorded in `verified_at` ([ADR-0008](0008-device-registration.md)). The [background verification push](0011-apns-delivery.md#proof-of-possession) precedes that check.
