# Initial deployment for sandbox verification

On 2026-11-04 the owner approved creation of the operator's API, D1 database and retry queue, the initial migration, storage of a sandbox-only APNs key as a Cloudflare secret, invitation-only tests on a physical device and retention of this configuration. The owner also approved CLI deployment as an exception to using a protected GitHub Environment for this initial deployment. Production APNs keys and X connectivity were outside the scope.

## Deployed configuration

- Cloudflare account `1657a0cfdeed30e3504b6f86cd9575e8`.
- Worker `notification-service`.
- Origin `https://notification-service.zunda-dev.workers.dev`.
- APNS-002 implementation `518055fa05780c11ebf57d33e10061f0803c5910`.
- Active version after setting secrets `b378de42-43f8-476d-b8f1-5ca1a6543191` (100%).
- D1 `notification-service`, `b19c69b6-066d-4cf0-a0c0-8274ae6f2d3d`, APAC.
- Queue `notification-apns-retries`, `fd5c2ef1cbe94723a1715b0841e0fb51`. Retention was 86400 seconds. This Worker was both producer and consumer.
- Cron `17,27,37,47 18 * * *` (UTC) combined four cleanup runs in one expression.
- APNs Sandbox, Topic Specific, restricted to `com.twitter-studio.Tweetbot`.

We added `queues:write` to Wrangler's existing OAuth scopes. The owner authorized the change in the browser. OAuth credentials remained encrypted at rest using a key in Keychain.

## Secrets

We set five Worker secrets. Never print or commit their values.

- `DEVICE_TOKEN_KEYS`
- `DEVICE_TOKEN_FINGERPRINT_KEY`
- `CHALLENGE_SIGNING_KEY`
- `ENROLLMENT_INVITE_CODE`
- `APNS_PROVIDER_KEYS`

Encryption, fingerprinting and challenges each used independent 32-byte random values. The invitation code also used 32 random bytes. We compared key check values with the existing `apps/api/scripts/key-check.mjs` before configuration. Only the check values went into vars. Keep backups and the `.p8` outside Git on the Mac in files with mode 0600 under a directory with mode 0700. Never copy the Mac's secret files into source or runbooks.

## Cost check

Before deployment, the dashboard showed the existing Workers Paid plan ($5/month plus usage). We kept the plan unchanged. It showed around 6,590 Worker requests out of 10 million included monthly, about 56,600 ms of CPU out of 30 million monthly and $0.00 in usage charges.

The D1 and queue lists were empty before creation. On 2026-11-04 we checked the official documentation for Paid allowances. D1 included the first 100,000 databases, 25 billion row reads and 50 million row writes per month and 5 GB storage. Queues included the first 10,000 queues and 1 million monthly operations. The initial setup and small tests used these allowances. They cannot guarantee ongoing cost or fit within the free plan. QA-001 will verify invitation limits, retries during failures and operating limits for CPU and D1.

## Execution and checks

We ran Wrangler 4.156.0 with Node.js and pnpm pinned by mise.

1. Created D1 and the queue. Explicitly set queue retention to 86400 seconds.
2. Applied `0000_init.sql` with `wrangler d1 migrations apply notification-service --remote`. All 25 commands succeeded.
3. `PRAGMA foreign_key_check` returned zero violations.
4. Independent code and security reviews of the deployment configuration had no findings.
5. `pnpm lint`, `pnpm typecheck`, 258 Workers tests, 5 CLI tests and API and probe dry runs passed.
6. Deployed the Worker with `wrangler deploy` and set the 5 secrets with `wrangler secret bulk`.
7. Checked the secret names, active version, queue retention and consumer, and observability through the Cloudflare API. Invocation logs and traces were disabled.
8. `curl https://notification-service.zunda-dev.workers.dev/health` returned `200` and `{"status":"ok"}`.

A health check with Python urllib's default User-Agent received Cloudflare 1010 before reaching the Worker. We checked with standard curl without changing configuration or impersonating a browser. iOS and user Worker traffic require separate measurements.

The temporary APNS-001 probe Worker had been deleted. We retained the operator's API as the owner-approved verification configuration. Other Workers were unchanged.

## iOS enrollment and proof of possession

That day, an automatically signed build on an iPhone 16 successfully completed invitation enrollment and device registration. The device initially remained unverified. The existing Workers Logs error was `apns_transport_or_signing_failed`. No secret values or destination URLs were printed.

A workerd test using the real transport reproduced a problem where Workers `fetch` stored on a class was called with a receiver other than globalThis. [PR #29](https://github.com/twitter-studio/notification-service/pull/29) (049bc39) fixed it. Independent code and security reviews and GitHub Codex review had no findings. CI, lint, type checks, 259 Workers tests, 5 CLI tests and the dry run passed.

We deployed the corrected main within the approved sandbox scope. Active version `6f3c3660-e3bd-4139-aa0c-50a549dffdc1` returned health 200. We added no invitation codes, APNs keys, permissions or resources.

[Tweetbot PR #393](https://github.com/twitter-studio/tweetbox/pull/393) (084cf22) distinguished `verification_sent: false` from waiting after a send. Automatically signed device and Simulator builds and 665 tests passed. Independent code and security reviews and GitHub Codex review had no findings. We confirmed the Japanese message for an unsent push on the physical device.

After the change we retried registration once from the device. The iPhone received a verification background push and returned the code to the API. D1 aggregates showed one verified device. The device showed delivery as “On,” and the unsent, waiting and failure indicators cleared. We never extracted codes, tokens or credentials to simulate verification on the device's behalf.

This established a live round trip through the operator's adapter and the iOS verification callback. Normal alert display, taps and live retries through the queue remained separate checks.

## Settings API and normal notifications

[Service PR #31](https://github.com/twitter-studio/notification-service/pull/31) (b97e51680afb70b8eddb68575e774a6adf7a5646) added three endpoints for settings retrieval, deletion and test notifications, plus ADR-0012. We deployed the merged main under the approved sandbox testing scope. The active version was `c199c2fa-69d9-494e-88df-150fdcee67bb`. Immediately before deployment we confirmed queue metrics backlog_count and backlog_bytes were both zero and updated with no old-format jobs pending. Health returned 200. All three new endpoints returned 401 for unauthenticated requests.

[Tweetbot PR #394](https://github.com/twitter-studio/tweetbox/pull/394) (4973bdd343d9d395d9ff5aa17e513cf43b312324) regenerated the client and connected settings retrieval, deletion, test notifications, foreground notification display and English and Japanese notification text read by the OS. Automatically signed device and Simulator builds, 670 iOS tests, 271 Workers tests and 5 CLI tests passed. We addressed feedback from independent code and security reviews and GitHub Codex review. ADR-0012 records why we omitted old queue format conversion and the deployment requirements.

On the device, we checked Japanese and English settings screens and delivery set to “On.” The display matched D1 when disabling and re-enabling notifications. We sent one notification from the test button and confirmed a sent response on-screen and one event in the daily count. The owner then confirmed that the iPhone 16 displayed a normal notification. This used the operator's API and actual adapter, independently of the probe.

Automated tests covered denied permissions, token updates, reinstallation and state after account deletion. The notification account on the device remained intact. IOS-001 met its acceptance criteria, completing Tweetbot #366 and service #24. Safe navigation on taps and invalid IDs remain for IOS-002 (Tweetbot #367).

## Real queue consumer path

A temporary script that underwent code and security reviews inserted a single notification with a 60-second delay into the empty `notification-apns-retries` queue. We used existing approved Cloudflare CLI authentication and first confirmed sandbox, the specified topic and exactly one active, verified device.

The only D1 reads were account, installation and device IDs, fingerprint, environment and topic. We retrieved no plaintext tokens, ciphertext, sessions or signing keys. The job used the regular consumer format and a fixed test notification payload. We neither printed nor stored secrets or fingerprint values in logs or local files. Before insertion, backlog_count and backlog_bytes were 0. The API returned success and its metadata reported backlog_bytes of 559. These metrics are best-effort, so a backlog_count of 0 immediately afterward could not establish completion.

This single path check used the management API, bypassing the app API's rate limits and daily quota. The consumer rechecked installation and device authorization in D1 as usual. The test did not reproduce enqueueing after an initial APNs failure or exponential backoff in the live environment. Both backlog_count and backlog_bytes later returned to zero. The owner saw a separate additional notification on the iPhone 16. This established the path from a real consumer rereading D1 through decryption and APNs sending to device display.

## Remaining gates

Automated tests for APNS-002 JWTs, response classification and bounded retries, along with sandbox delivery through both normal notifications and a real queue consumer, met issue #8's acceptance criteria. We did not induce a real initial APNs 429 or 5xx to test automatic enqueueing, retries and exhaustion. Live fault tests, load, cost, log and alert checks remain for QA-001 (service #9). Normal HTTP 200 and device display alone cannot establish successful retries after failure. Tweetbot #367 tracks notification taps.

## References

- [Cloudflare D1 pricing](https://developers.cloudflare.com/d1/platform/pricing/)
- [Cloudflare Queues pricing](https://developers.cloudflare.com/queues/platform/pricing/)
- [Cloudflare Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/)
- [Cloudflare 1010 and workers.dev limitations](https://developers.cloudflare.com/support/troubleshooting/http-status-codes/cloudflare-1xxx-errors/error-1010/)
