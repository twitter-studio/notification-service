# ADR-0011: APNs signing, proof of possession and delayed retries

Status: Accepted / 2026-11-04

Note (2026-12-24): The relay moved to Swift ([ADR-0017](0017-swift-wasm.md)), which lists two differences in delivery: a response whose body breaks off, and concurrent JWT signatures. The TypeScript gateway that this record describes remains only in the isolated fault tests (`apps/api/qa`).

## Context

The Worker sends notifications directly to APNs. Apple requires a 15-minute wait before retrying 5xx responses, ruling out short retries within ADR-0009's 60-second delivery window.

## Decision

### Keys and JWTs

- Store `APNS_PROVIDER_KEYS` as a JSON array in a Cloudflare secret. Each entry contains only `environment`, `topic`, `key_id`, `team_id` and `private_key` (PKCS8 PEM).
- Configure a Sandbox, Topic Specific key for that environment and Bundle ID only. Use a separate production key. Reject duplicate environment/topic pairs and duplicate Key IDs. Skip delivery without a matching key.
- Leave delivery disabled when unconfigured. Malformed APNs settings affect delivery only. Health checks, enrollment, credential revocation and other operations remain available.
- Sign with P-256 / ES256 using Workers Web Crypto. The JWT header contains `alg` and `kid`. Claims are `iss` and `iat`. Use a 64-byte IEEE P1363 signature.
- Share the signing key and JWT within an isolate. Return the same signing Promise to concurrent requests. Reuse JWTs younger than 50 minutes and refresh after 50 minutes. If the clock moves backward, fail the operation to avoid issuing a JWT too soon.
- Limit APNs requests to 10 seconds. Disable redirects and send only to fixed sandbox and production endpoints. Honor caller cancellation.
- Treat `200` as acceptance. On `403`, emit a structured authentication error without immediate re-signing or retry. Skip retries for other permanent failures too. Keep external bodies, exception messages and destination URLs out of logs.

### Invalid tokens

- Treat `400 BadDeviceToken` and `410 Unregistered` as invalid. For 410, invalidate only when APNs supplies a `timestamp` (Unix milliseconds).
- During invalidation, use SQL to match the ciphertext from the send (a fresh IV per registration), fingerprint, environment and topic. Require the last update to be no later than the earlier of send start and the 410 timestamp.
- Even re-registering the same token changes the ciphertext. Late responses cannot disable a new registration. Registrations newer than a stale 410 timestamp remain active too.

### Delayed retries

- Normally send once during the HTTP request. Enqueue only transient failures (`429`, `5xx`, network failures and timeouts) in `notification-apns-retries`.
- Start with a 60-second base for `429` and network failures and 900 seconds for 5xx. Double the next base up to 1800 seconds and add 0–10% positive jitter. Never retry a 5xx before 15 minutes.
- Configure the queue with `max_batch_size = 1` and `max_retries = 1`. The normal path allows 3 sends total, one initial attempt and two queued attempts. The consumer also validates the attempt count. Discard jobs after one hour from the initial send.
- If enqueueing fails, return 503 from relay intake and release the ADR-0009 lease to allow a retry by the user's Worker. Successful enqueueing returns `queued` for that device. The relay responds with 202 and `accepted` after processing all devices.
- Store account, device and accepted credential IDs, fingerprint, environment, topic, collapse ID, APNs ID, expiration and the notification payload in the queue. Payloads may include previews or follower details when configured. Revalidate follower information on retries per [ADR-0009](0009-relay-notifications.md). Exclude plaintext device tokens, signing keys, JWTs and verification codes.
- Require a UUID `route_id` for every relay retry. Only the fixed `test` payload from [the installation test endpoint](0012-app-notification-settings.md) omits a route and uses installation authority. Acknowledge and discard jobs with missing or invalid relay routes or mismatched authority before delivery.
- Before every retry, reread the credential's account, revocation and expiration and the device's ownership, active status, verification, fingerprint, environment and topic from D1. Check that the stored topic still matches both the job and the [single configured topic](0016-tweetbox.md). Skip delivery after deletion, disabling notifications, revoking an installation or changing the token. Revoking or rotating a relay credential also discards pending jobs accepted under that credential.
- Keep APNs ID and collapse ID unchanged across attempts. A lost connection after APNs acceptance or a Worker crash may still produce duplicates. Neither delivery nor deduplication is strictly guaranteed.
- Acknowledge jobs at the attempt limit or on permanent failure and emit an error. Omit a dead letter queue and any operator dashboard exposing individual failed payloads. QA-001 must verify how to detect anomalies from aggregate data and account for possible missed notifications.

### Proof of possession

- `DeviceVerificationSender` sends a background push containing `aps.content-available = 1`, `verification.device_id` and `verification.code`. Use `apns-push-type = background` and priority 5. Keep the code out of alert text.
- Match the registration code's 10-minute expiration. Skip delayed retries. iOS may delay or drop background pushes. If one never arrives, the app registers the same token again to receive a new code.
- IOS-001 checks its device ID and the code format before returning the code to the verification API. Background receipt, notification taps and main app localization remain iOS acceptance criteria.

### Cost and deployment

- Official documentation on 2026-11-04 listed 10,000 operations per day and 24-hour retention for Queues Free. For a message under 64 KB, write, read and delete each cost one operation. A retry adds a read.
- This queue handles only failed devices. Two consumer attempts through acknowledgment cost 4 operations per job. If all 1,000 daily events for one device on one account suffer transient failure, that uses 4,000 operations. Two accounts use 8,000 and three use 12,000, exceeding the free quota. Other queues share this account quota. Free usage is limited.
- Each retry also adds credential and device reads. Make measured queue invocations, Workers CPU and D1 reads together with invitation limits a QA-001 deployment gate.
- Obtain approval before creating resources, storing APNs private keys in Cloudflare, or deploying the API. Use a protected GitHub Environment and narrowly scoped credentials.
- Disable invocation logs and traces. Retain only structured console logs with predefined fields. Never use debugging or tailing that records APNs URLs, headers or request and response bodies.

## References

- [Apple: token-based connection](https://developer.apple.com/documentation/usernotifications/establishing-a-token-based-connection-to-apns)
- [Apple: APNs responses](https://developer.apple.com/documentation/usernotifications/handling-notification-responses-from-apns)
- [Apple: background updates](https://developer.apple.com/documentation/usernotifications/pushing-background-updates-to-your-app)
- [Cloudflare: Queues pricing](https://developers.cloudflare.com/queues/platform/pricing/)
- [Cloudflare: Queues limits](https://developers.cloudflare.com/queues/platform/limits/)
- [Cloudflare: retries and delays](https://developers.cloudflare.com/queues/configuration/batching-retries/)
- [Cloudflare: invocation logs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/)
