# ADR-0016: Align the App ID and APNs destination for the Tweetbox migration

2026-12-21. Owner decision. [notification-service#121](https://github.com/twitter-studio/notification-service/issues/121)

## Context

Tweetbox ships with a different Bundle ID. Users register again from the new app without carrying over earlier notification registrations. Updating only the device registration allowlist would leave delivery to existing devices and queued retries active.

## Decision

| Setting           | Before cutover                           | After cutover                            |
| ----------------- | ---------------------------------------- | ---------------------------------------- |
| App Attest App ID | `PU5HXZ4FZ2.com.twitter-studio.Tweetbot` | `PU5HXZ4FZ2.com.twitter-studio.Tweetbox` |
| APNs topic        | `com.twitter-studio.Tweetbot`            | `com.twitter-studio.Tweetbox`            |

- Restrict device registration, relaying, test notifications and queued retries to devices whose topics appear in the current `APNS_TOPICS`. Never rewrite old registrations or tokens to the new ID.
- Require the old ID pair in pre-deployment checks only for an explicitly selected [cutover operation](../../ops/deployment.md#switching-to-tweetbox). Require the new pair for regular deployments and retests. Preserve the App Attest mode and environment.
- Before the production switch, close enrollment and delivery and release test slots. During an emergency stop only, even with a nonempty queue, close both switches while preserving the current ID pair if the Worker configuration and sole active version both use the old IDs or both use the new IDs.
- The new App ID is a configuration value. Verify it separately in a signed application and deploy to production separately.

## Alternatives considered

Running both versions would require verifying two App IDs and continuing to manage notifications per destination. Removing pre-deployment ID checks would risk modifying a Worker for a different app.

## Consequences

Disconnect the old app before switching. After cutover, the old app's App Attest no longer matches the current configuration, preventing authenticated disconnection. Notifications already accepted by APNs remain in flight.
