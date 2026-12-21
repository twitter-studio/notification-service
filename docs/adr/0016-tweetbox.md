# ADR-0016: Require the Tweetbox App ID and APNs topic

The owner chose separate registrations for Tweetbox on 2026-12-21. See [notification-service#121](https://github.com/twitter-studio/notification-service/issues/121).

## Context

An App ID change affects attestation, active registrations and pending retries. Checking only new registrations would leave existing destinations eligible for delivery.

## Decision

- Use `PU5HXZ4FZ2.com.twitter-studio.Tweetbox` for App Attest and `com.twitter-studio.Tweetbox` for the APNs topic. Verify the entitlement in the signed app.
- Check both identifiers and the environment before updating an existing relay, including during an emergency stop. Reject unexpected identifiers or App Attest fields. The initial bootstrap Worker has its own restricted checks.
- Keep the `APNS_TOPICS` binding name. Its value is a single bundle ID. Require an exact, case-sensitive match for device registration, relaying, test notifications and queued retries. Reject empty settings, surrounding whitespace and comma-separated lists. Never rewrite existing registrations or tokens for a different app.

## Alternatives considered

Accepting multiple apps would require separate identity checks and delivery routing. Allowing a deployment to change identities could overwrite a Worker serving another app.

## Consequences

Each app needs its own registration. If a deployment reports an identifier mismatch, stop and check the target and active configuration before proceeding. Notifications already accepted by APNs cannot be recalled.
