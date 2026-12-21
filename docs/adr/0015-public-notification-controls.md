# ADR-0015: Pause public notification enrollment and delivery independently

2026-11-05. Release candidate for [RELEASE-001](https://github.com/twitter-studio/notification-docs/issues/3). Enabling this in a live environment requires owner approval.

## Context

App Attest's `required` mode permits enrollment without a shared invitation code. We need to close enrollment before public launch or during incidents. Changing the App Attest mode would also change authentication requirements. During a delivery-only pause, users must still be able to turn notifications off or delete their registrations.

## Decision

Only when `APP_ATTEST_POLICY` combines `mode=required` and `environment=production`, require an explicit `true` separately for enrollment and delivery.

| Variable                    | Scope                                                                      | Any value except `true`                                                                                          |
| --------------------------- | -------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `PUBLIC_ENROLLMENT_ENABLED` | `POST /v1/enrollments`                                                     | Return 403. Reject even requests using previously issued challenges during the pause.                            |
| `PUBLIC_DELIVERY_ENABLED`   | Relay, test notifications, device registration and updates, retry consumer | Return HTTP 503 with `Retry-After`. For jobs received during the pause, record the discard and acknowledge them. |

Leave existing session renewal, settings retrieval, delivery opt-out, credential revocation and deletion available. Preserve invitation and development behavior. Switches apply per Worker deployment. They cannot affect work already started on a previous version or notifications already accepted by APNs.

On 2026-12-21 the owner retired the single-device testing exception. A stale `PUBLIC_TRIAL` binding blocks enrollment and delivery even when the switches are on. The deployment workflow rejects the binding and retired inputs.

## Alternatives considered

- **Change the invitation secret or App Attest policy.** Pausing enrollment would also change authentication and broaden the scope of verification.
- **Pause only the queue.** Direct APNs sends from HTTP requests would continue.
- **Retain pending retries while intake is stopped.** Pre-incident jobs could arrive after resumption. Check both sides' queues and credentials when resuming.

## Public deployment

Isolate the public Worker, D1, queue and App Attest configuration from the test environment. Prepare a protected public Environment and deployment procedure, then obtain approval for the target SHA and configuration before proceeding. Start with both switches `false`. Follow the [public notification lifecycle guide](https://github.com/twitter-studio/notification-docs/blob/main/docs/operations/public-notification-lifecycle.md) and record pause and resume checks for both the operator and the user in the release decision.

## Production database maintenance

On 2026-12-21 the owner approved a separate maintenance deployment for [D1 migrations](../../ops/deployment.md#protect-an-existing-production-database). A regular pause allows account deletion, session renewal and scheduled cleanup. These operations can race with a parent table rebuild. Disconnecting all destinations would disrupt users and still leave session and cleanup writes possible.

The protected workflow deploys a separate entry point that never calls D1, including during scheduled tasks and retries. Enrollment stays closed and the health probe and queue metrics remain available. All other requests receive 503, including settings and deletion. Existing database migrations require the active Worker to carry the matching main SHA in `PUBLIC_D1_MAINTENANCE_SHA` and both switches to be closed. A normal deployment removes the marker and restores the regular entry point. The isolated initial bootstrap continues to use its own checks.
