# ADR-0009: Relay intake and device delivery

Status: Accepted / 2026-11-04

Note (2026-12-24): The relay moved to Swift ([ADR-0017](0017-swift-wasm.md)). Function and file names below are those of the TypeScript version, which is removed. The decisions stand. The code is in `apps/api/Sources/RelayCore`.

## Context

Section 4 of design v1.1 requires the user's Worker to call `POST /v1/notifications` with a relay credential. The operator's API delivers to devices on the credential's account. Requirements include a body size limit, an event type allowlist, UTC timestamps, per-account rate limits and deduplication by `event_id`. DB-001 also left us to define retries during processing and to reject replays after acceptance records expire by checking event freshness (ADR-0004 and ADR-0005).

## Decision

### Accepted request body

- Determine the destination account solely from the relay credential (`requireRelayCredential`, ADR-0007).
- Accept only the following fields. Return 422 for unknown keys or missing required fields.
  - `event_id` contains 1–128 characters from `[A-Za-z0-9._:-]`.
  - `type` must be on the allowlist (`mention`, `reply`, `quote`, `retweet`, `like`, `follow` or `dm`).
  - `route_id` is the app-issued UUID that selects the account in Tweetbox. Require it for every event, including Worker connection tests.
  - `post_id` contains up to 19 digits with no leading zero. X IDs are 64-bit integers. Require it for all types except `follow` and `dm`.
  - `occurred_at` is an RFC 3339 timestamp in UTC ending in `Z`.
  - `preview` is optional and valid only for mentions, replies, quote tweets, retweets and likes. The `author` is the X username of the account that triggered the notification, without @. The `excerpt` contains 1–280 UTF-16 code units of plain text. Reject control characters and bidirectional text controls. Since 2026-11-12, the same account's `author_name` (display name, 1–100 UTF-16 code units with the same character restrictions) and `author_image` (a URL under `https://pbs.twimg.com/profile_images/`, up to 512 characters without a query) are also optional.
  - For `follow`, `follower_username` can identify a public or private follower without the @. Only when a username is present, accept either or both of that person's display name (`follower_name`) and profile image URL (`follower_image`). Apply the same restrictions as `author_name` and `author_image` on posts, and also disallow URL fragments. The user's Worker includes the display name and image URL only when previews are enabled.
  - For `dm`, reject plaintext contents. Accept an optional encrypted `dm_preview` bound to the route and event ID. Send APNs a fixed message announcing receipt.
- Return 422 if `occurred_at` is more than 5 minutes in the future (beyond clock skew) or older than the acceptance retention period (7 days) minus the cleanup interval (1 day) and clock skew (5 minutes). Deleted records can no longer prevent replays.
- Limit the body to 4 KiB, as on other endpoints (ADR-0006).

### Deduplication and retries during processing

- Compute the key (`event_key`) for acceptance records (`delivery_dedup`) as the HMAC-SHA256 of the account and `event_id`.
  - An `event_id` may contain an X ID. Store neither the raw value nor an unkeyed hash in the database. Predictable values such as `mention:<tweet ID>` could be identified by hashing candidates and comparing them to an unkeyed hash.
  - Including the account produces different keys across accounts for the same `event_id` and prevents linking accounts.
  - Use the device token fingerprint key, which stays fixed (ADR-0005). Separate this purpose with the prefix `twitter-studio/event-key/v1`.
  - The fixed length also fits the APNs `apns-collapse-id` limit of 64 bytes.
- Store the state (`processing` or `done`), last update time and lease marker (`lease_id`). Use server time to prevent senders from expiring records early.
- First read the state of a single record. Answer completed duplicates and in-flight retries before checking the daily cap so responses stay consistent even at the cap. Recheck acceptance in the single write statement in case another request won the race after the read.
- For a new event, count it toward daily usage, insert a `processing` record, deliver to devices, mark `done` and return 202 (`status: "accepted"`).
- For a completed event (`done`), return 202 (`status: "duplicate"`) without resending.
- For an in-flight event (`processing`), return 409 with `Retry-After: 30`.
- After 2 minutes in `processing`, assume the Worker stopped mid-delivery. Allow a retry to take over and send.
- Change the lease marker on each acceptance or takeover. Only a `processing` record with the current marker can be completed (`completeEvent`) or deleted (`releaseEvent`). The previous request loses both rights after takeover. If it could delete the record, a third request could be accepted and send yet again.
- Cap device delivery at 60 seconds, below the 2-minute lease. Pass `PushGateway` an `AbortSignal` for the remaining time. Stop sending to remaining devices at timeout.
- If writing the acceptance record fails (for example, in D1), return 503 with `Retry-After: 60`.
- On mid-delivery failure (D1, key configuration or similar), delete the record matching the current marker and return 503 with `Retry-After: 60`. If some sends already succeeded, a retry can deliver twice (at-least-once delivery, ADR-0001 §5).
- If marking a record complete fails after sending, log the failure and return 202 because delivery already ran. The record remains in progress. A retry after lease expiration may resend.
- If another request has taken over an expired lease by completion time, leave completion to that request and log `relay_lease_lost`. The new holder sends and completes the record, resulting in duplicate delivery.

### Device delivery

- Target active devices on the account with verified token possession and an exact match for the [configured APNs topic](0016-tweetbox.md) (`listDeliveryDevices`, ADR-0004 and ADR-0008). Skip devices with unreadable ciphertext and continue with the others.
- With no destination devices, return 202 without writing an acceptance record to conserve D1 writes.
- Use `PushGateway` (design §5) for [direct APNs delivery and delayed retries](0011-apns-delivery.md). Handle results per device.
  - APNs acceptance returns `sent`. On a transient failure, the APNs client returns `retry`. The gateway returns `queued` once it enqueues that device's retry. If enqueueing fails, release the lease and return 503 as for other mid-delivery failures.
  - On `invalid_token`, invalidate only the matching registration. Check the registration ciphertext, send time and any APNs invalidation timestamp so a late response cannot disable a new registration.
  - For `failed` and `not_configured`, continue without retrying the device. Complete acceptance once all devices have been processed, including those with queued retries.
  - Log counts by result without tokens or device IDs. Use error level for `failed`, `not_configured`, unreadable ciphertext or devices skipped at the deadline.
- Pass `route_id` unchanged to APNs and through delayed retries. The route grants no authority to select a device.
- For notifications without a preview, use the app's localized stock message (`loc-key`).
  - The format is `{"aps":{"alert":{"loc-key":"You have a new notification."},"sound":"default"},"event_type":"mention","post_id":"…","route_id":"…"}`.
  - When a preview is present, the API builds the title as `@username` and uses the excerpt as the body. Reject arbitrary titles and tap destination URLs. Pass previews to APNs and the delayed retry queue. Keep them out of D1 and logs.
  - For previews, set `mutable-content` and include `actor` (`username` and optional `name` and `image`). The app's notification extension rebuilds the notification as a Communication Notification from the sender (owner decision, 2026-11-12. See notification-docs ADR-0005 for tweet previews and ADR-0006 for DMs). Preserve the title and body for display if the extension does not run. Use the display name and icon of the same account as `author`. Keep them out of D1 and logs.
  - The app supplies the `loc-key` translation, validates `post_id` and opens only predefined X screens (IOS-001). iOS resolves `loc-key` from the main app bundle, so put translations in the app target. Tweetbox's screen translations live separately in the TweetboxUI package.
- Set `mutable-content` for follow notifications and preserve any `follower_username`. When a display name or image URL is available, include the username and supplied details in the same `actor` format used for posts. The notification extension uses the follower's details. Without profile information, it retains the previous username-based message or fixed follow message. If the extension does not run, display the generic stock message.
  - Pass usernames, display names and image URLs to APNs and the delayed retry queue. Keep them out of D1 and logs. On retry, when `actor` exists, verify that `username` exactly matches `follower_username` including case and that a display name or image URL is present.
  - The Worker sends the connection test `pairing_test_<UUIDv4>` as `follow`. Omit follower information and `mutable-content` and deliver the generic stock message.

### Rate limits

- Allow 30 requests per account per minute (`RELAY_RATE_LIMITER`, `relay:<account ID>`). Count after validating the relay credential and before validating the body so malformed bodies count too. Use namespace 1004 (registry in ADR-0006).
- Cap each account at 1,000 events per day. Only for new events with no record, increment a single per-account counter row (`relay_usage`) in one statement. Above the cap return 429 and a `Retry-After` giving seconds until the next UTC midnight.
  - Start each day at midnight UTC, matching the D1 free plan's reset to prevent two days of allowed usage in one quota window.
  - Exclude takeovers of stalled in-progress records. Initial acceptance already counted them. Allow takeover and delivery even at the cap.
  - Count retries again if delivery failed and the record was deleted. Never decrement the counter. This may overcount but cannot exceed the cap.
  - The Rate Limiting binding supports only 10- or 60-second periods, so store the daily cap in the database.
  - Counting acceptance records on each request near the cap would read roughly the cap's worth of rows each time and exhaust D1 reads, as a follow-up review found. A counter reads and writes one row and closes the gap between counting and writing.
- **Estimated D1 writes.** Each accepted event writes roughly 6 rows. The counter costs 1, inserting the record costs 2 (table and primary key index), completion costs 1 and cleanup after 7 days costs 2. An account at its cap writes around 6,000 rows daily. About 16 such accounts exhaust the free plan's 100,000 daily writes.
- **Estimated D1 reads.** A request for an account with a device reads roughly 10 rows (11–12 on acceptance, 8 for duplicates, 9 for a daily-cap 429 and 5 without a device). Sustained requests at the per-minute limit of 30 read about 400,000 rows per day. Around 12 such accounts exhaust the free plan's 5 million daily reads.
  - Even requests over the per-minute limit read about 4 rows because credential validation precedes the 429. Only the Workers request quota limits the volume of these requests.
  - Daily cleanup reads nearly every device row once to find unused devices (ADR-0004) and 2–6 rows per account to find abandoned accounts (ADR-0010).
- Exhausting either quota stops enrollment and relaying for all accounts until midnight UTC. This capacity should suffice during invitation-only testing. Before expanding testing or opening enrollment (AUTH-003), choose a paid plan or an overall cap.
- Divide periodic cleanup by the firing minute of one Cron expression (`17,27,37,47 18 * * *`). The free plan allows 50 D1 queries per invocation, counting a batch as one. Limit each run to 45 queries. Daily cleanup capacity follows.
  - 45,000 acceptance records, equivalent to 45 accounts at their daily cap.
  - 15,000 rows per table for used challenges, sessions, revoked credentials and device verification records. Each installation retains only 5 sessions, and users typically consume a few dozen challenges daily. A key holder deliberately generating more would exhaust D1 writes first.
  - 22,000 devices and 40 abandoned accounts.
  - The free plan limits CPU time per Cron invocation to 10 ms. A large backlog may exceed that, but each batch commits separately, so cleanup should resume the next day (unverified). Scan acceptance records by rowid, roughly in acceptance order, without an index. An account-ordered index would repeatedly read recent records of earlier accounts in every batch. Omit an acceptance-time index to avoid extra writes per event.
- Before looking up relay credentials in D1, enforce the separate authentication rate limit described in [ADR-0006](0006-enrollment-and-sessions.md#rate-limits-before-authentication-lookups-2026-11-16-84). Keep the per-account limit and daily quota after authentication.

### Contract with the sender (user's Worker)

- For 409, 429, 503 or 500, wait the number of seconds in `Retry-After` (default 60) before retrying.
- For 401, 403, 413, 415 or 422, never retry the same content. Notify the user on 401 because the credential may have rotated (ADR-0007). Treat a 422 as a terminal rejection, including for follow notifications.
- Finish retries within 1 day of the event time to stay inside both the acceptance retention window and the maximum event age.

## Alternatives considered

- **Display the sender's title or body verbatim.** Senders could impersonate another app or the operator or include external URLs. This also conflicts with the design's default of messages without content.
- **Use the sender's `occurred_at` in acceptance records.** A sender could backdate records to trigger early deletion and duplicate delivery on retry.
- **Return 202 for retries in progress.** If the first attempt failed and deleted its record, nobody would retry and the notification would be lost.
- **Return 503 for retries in progress.** Both statuses trigger retries, but sender logs should distinguish failed delivery (503) from delivery in progress (409).
- **Prevent preemption using a leaked relay credential and predictable `event_id` values.** A holder can submit likely IDs first and suppress genuine notifications as duplicates. Sender-chosen IDs make this unavoidable. Credential rotation stops it (ADR-0007). The sender (USER-001) should make `event_id` hard to predict.
- **Return 503 for the whole event after enqueueing a device retry.** Retrying the whole event could duplicate delivery to successful devices.

## Consequences

- APNs delivery (APNS-002) implements `PushGateway` and passes it to `createApp`. It uses `event_key` as `apns-collapse-id` across attempts. Revoking or rotating the credential used at intake also stops pending retries.
- The user's Worker (USER-001) follows the retry contract above.
- The app (IOS-001) localizes `You have a new notification.` and validates `route_id`, `event_type` and any `post_id` before opening the destination.
