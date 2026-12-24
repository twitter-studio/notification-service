# Update the operator's sandbox with approval

This procedure targets the existing, paused sandbox. Run `.github/workflows/deploy-sandbox.yml` manually from main only. It creates no resources, registers no secrets, makes no X API calls and cannot switch to production.

## Setup before enabling deployment

The owner must check scope and cost before approving live Environments, scoped tokens, activation and deployment. Publishing the repository alone never starts a deployment. Before publication the private repository on the Free plan lacked the required protections, so live configuration and verification through Environments remained incomplete.

1. Create the `sandbox` Environment. Create a separate `sandbox-migrations` Environment for D1 migrations.
2. Set Required reviewers to exactly one User, the person who will approve. Set the repository variable `DEPLOY_REVIEWER` to that login. Add exactly one branch rule for main. Allow no tags or additional branches.
3. Disable administrator bypass of protection rules. If the same person starts and approves the run, turn off Prevent self-review. Before making changes, also check that person's approval history for this run.
4. Leave the repository variable `SANDBOX_DEPLOY_ENABLED` unset or false during setup. The owner enables it only after checking protections and credentials. Store secrets only as Environment secrets.

## Environment variables and credentials

| Variable                | Value                                                                         |
| ----------------------- | ----------------------------------------------------------------------------- |
| `CLOUDFLARE_ACCOUNT_ID` | Approved account ID in 32 hexadecimal digits                                  |
| `WORKER_NAME`           | Name of the existing target Worker                                            |
| `CF_WORKER_SUBDOMAIN`   | Account portion of workers.dev. Custom domains are outside scope.             |
| `CF_QUEUE_ID`           | Existing queue ID in 32 hexadecimal digits. Also verify its name and binding. |
| `D1_DATABASE_ID`        | UUID of the existing D1 database. Use the same target in both Environments.   |

The operator's Worker and D1 database are named `notification-service`. The queue is `notification-apns-retries`. Keep invitation-only enrollment and the development environment. Verify that the App Attest policy contains exactly the expected mode, environment and [Tweetbox App ID](../docs/adr/0016-tweetbox.md). In both sandbox and production, check that `APNS_TOPICS` is exactly `com.twitter-studio.Tweetbox`. Whitespace or a comma-separated list blocks registration and delivery. Before deployment permit only key additions that preserve existing KCVs. After deployment require an exact match with the target configuration.

Limit the `sandbox` token to Worker Editor access for the target account and Worker, updates to the existing queue consumer and necessary D1 Read access. Grant the `sandbox-migrations` token only Edit access to the target D1 database. Give it no write access to Workers or Queues. Restrict scopes to individual resources where supported and confirm them on the actual token issuance screen.

Store only the Cloudflare token in the `CLOUDFLARE_API_TOKEN` Environment secret. Use separate tokens for operator and user deployments and for deployments and migrations. Keep APNs keys, X credentials, relay credentials and encryption keys on Cloudflare. Never duplicate them in GitHub. If permissions are insufficient or a plan change is necessary, stop without widening the scope.

## Regular updates

Wait until the push runs of both workflows, CI and Swift, have passed for the target SHA on main. Every operation needs both, including migrations and maintenance, because the Swift workflow is the one that runs the tests. It also compiles the [relay](../docs/adr/0017-swift-wasm.md), and the deployment takes that program from it without compiling again and records its SHA-256 in the summary of the run. GitHub keeps the program for 90 days. If the Swift run failed, run it again. After the 90 days, merge a newer commit. Confirm unsubscription, stopped sends and queue count and bytes both at zero. Never purge the queue to empty it. Start a manual run from main with the full SHA in `target_sha` and `deploy:<full SHA>` in `confirmation`. Check the maintenance confirmation, select deploy as the operation and check the schema confirmation. The designated reviewer checks the SHA, settings and scope of the pause before personally approving the Environment.

Success reports `sandbox_deployed` and the active version. The workflow verifies vars, secret names, bindings, one version serving 100%, an empty queue, Cron and health. Separately check that heartbeat and alerts remain in place. Health alone cannot prove notification delivery.

Re-run jobs is rejected for failed runs. Check the actual active version, settings and queue, then start a new manual run with fresh approval. A failed run may already have deployed. There is no automatic rollback.

### After a deployment of the relay

Check Workers Logs for `warm_up_failed`, which does not affect the health check, and for `app_attest_attestation_rejected` and `app_attest_assertion_rejected`.

The workflows deploy the Swift program whatever ran before. If an environment still runs the TypeScript version, which commits before its removal could deploy, treat the next deployment as the switch: stop senders, require an empty queue, enroll a physical device and renew its session on the sandbox first, and in production enroll a TestFlight installation and send it a notification afterward. Watch the HTTP 5xx and 401 monitors and CPU time. The repository variable `PUBLIC_PRODUCTION_SWIFT_ENABLED` is no longer read and can be deleted.

### Going back to an earlier program

The workflows deploy only the head of main. To run an earlier program, revert the change on main, wait for both workflows, and deploy that commit with the steps above. There is no faster way: an earlier program cannot be selected, and a failed run is not rolled back. If the relay fails so that requests get 5xx in production, use the [emergency shutdown](#emergency-shutdown-of-enrollment-and-delivery) with the current head first if it can still be deployed, and keep senders stopped. The shutdown deploys the same program with enrollment and delivery off, so it does not help against a program that cannot start. Never purge the queue.

### Required account routes

In each environment, confirm all senders include the app-issued `route_id` UUID on every [relay event](../docs/adr/0009-relay-notifications.md), including Worker connection tests. Check that both the sender and APNs retry queues have drained before deploying the stricter relay. Missing or invalid routes cause a terminal 422 at intake and an `invalid_job` discard on retry. Only the app's installation test at `POST /v1/notifications/test` uses no route.

### Follower profiles

Verify that the relay and retry consumer support [follower display names and profile images](../docs/adr/0009-relay-notifications.md) before enabling these fields on the user's Worker. Keep that support in any rollback version. A follow may include a username alone alongside the required route. Use a follow with profile details to check profile display. The Worker connection test always shows generic text.

### Enrollment with DeviceCheck

Macs have no App Attest and enroll with DeviceCheck ([ADR-0014](../docs/adr/0014-app-attest.md)). It is off until the owner sets the secret.

1. Apply migration `0003_device_check_enrollment` and deploy the relay that supports it, in that order. The earlier relay works with the new table.
2. Create a key with only DeviceCheck enabled in Apple Developer. Store `{"key_id":"…","team_id":"…","private_key":"…"}` as the Cloudflare secret `DEVICE_CHECK_KEY` of the target Worker. Never duplicate it in GitHub.
3. Enroll a Mac with a TestFlight build. Check Workers Logs for `device_check_response` with status 200. Status 401 or 403 means that Apple refuses the key.

To stop only these enrollments, delete the secret. Macs that are already enrolled continue to work. The deployment workflow accepts the Worker with or without it.

Before you revert the commit that added DeviceCheck, delete the secret. The earlier deployment workflow rejects a Worker with an unknown secret, and that includes the emergency shutdown. The earlier relay also rejects the sessions of enrolled Macs, so they get no new session until this version returns.

## D1 migration

Migrations `0002_restrict_installation_attestation` and `0003_device_check_enrollment` rebuild the parent table without changing the stored values. Follow the applicable maintenance and approval steps below for each environment. For a confirmed empty database during initial setup, apply the complete migration sequence together. Check that the expected tables exist and that `PRAGMA foreign_key_check` returns no rows before opening access.

For an existing database, confirm that all migrations before the first pending one, at least `0000` and `0001`, and their tables are present. Stop if anything is missing or the recorded migrations differ from the expected baseline. After stopping writers and confirming the recovery point, check the target with a read-only query.

```sql
SELECT COUNT(*) AS incompatible FROM installations
WHERE attestation_state IS NULL OR attestation_state NOT IN ('pending', 'verified', 'device_check');
```

Proceed only if the count is zero. If it is nonzero, stop and investigate without converting or deleting records. Record only aggregate counts for `installations`, `devices`, `sessions` and `installation_attestations`. Before resuming writes, compare those counts and require `PRAGMA foreign_key_check` to return no rows. Keep row data out of logs.

Review SQL, the target D1 database and compatibility with the previous code. Confirm the recovery point and that all writes have stopped, including those from the app, relay, Cron and consumer. Keep database contents and backups out of CI logs. In a separate run select operation=migrate, enter `migrate:<full SHA>` and confirm maintenance and backup. The designated reviewer personally approves `sandbox-migrations`.

After `migration_applied`, verify migration status and integrity through a protected administrative channel. Then update the Worker in a separate run. The reviewer must check write suspension and backups as prerequisites. The workflow cannot verify every writer or recovery contents. Database restoration can also reverse valid updates, deletions and revocations, so obtain separate approval for its impact before restoring.

### Protect an existing production database

Use the protected workflow three times on the same reviewed main SHA. Keep the deployment gate disabled between runs. Use the same account, D1, Worker and queue throughout. The owner approves each Environment. The normal closed and emergency stop modes leave authenticated writers active and cannot prepare an existing database for migration.

1. Check both queues, confirm that senders use account routes, record a D1 Time Travel bookmark privately, and agree on the maintenance window and recovery procedure. Confirm that the previous application remains compatible. Separate approval is required to restore a database. Prepare temporary, separate D1 edit and Worker and Queue read credentials in `production-migrations`. Confirm there are no other D1 writers.
2. Select `operation=deploy`, `public_mode=maintenance` and `deploy-maintenance:<full SHA>`. Confirm maintenance and the recovery point. This deploys the [maintenance entry point](../apps/api/src/d1-maintenance.ts), which contains none of the relay, while migrations are still pending. Expect `public_production_maintenance_deployed`. Verify the single active version, the SHA marker, both switches off, health 200 and enrollment 403. Check that an empty session request gets 503. Other API operations including account deletion are unavailable. No retries are sent. Keep the queues empty and never purge them.
3. Allow in-flight work to finish. Verify the maintenance response at the public origin and check for remaining D1 writers. Capture a fresh recovery bookmark, check foreign keys and record the aggregate counts above. Confirm there are no incompatible rows before continuing.
4. Select `operation=migrate`, `public_mode=closed` and `migrate:<full SHA>`. Confirm maintenance and the backup. The workflow checks the active revision's marker and both closed switches. After `migration_applied`, verify the migration ledger, constraints, aggregate counts, database integrity and foreign keys. If anything is uncertain, keep maintenance active and inspect the current state before another action. Never blindly repeat the migration.
5. Remove the temporary migration secrets and revoke both tokens. Follow [Start normal operation](#start-normal-operation) on the same SHA, confirming the schema only after verification. Require the marker to be absent and both switches to be open. Check health, enrollment rejection for an invalid challenge, queues and scheduled monitoring. Reset `PUBLIC_PRODUCTION_DEPLOY_ENABLED` after every run.

## Additional operations documentation

[notification-docs](https://github.com/twitter-studio/notification-docs/blob/main/docs/operations/recovery.md) contains detailed operator procedures for incidents, key rotation and deletion. These private materials are available only to administrators with access. Publishing code is separate from approving live service enrollment and public operation.

See [GitHub Environments](https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/manage-environments) and [Cloudflare permissions](https://developers.cloudflare.com/workers/authorization/workers/) for the underlying requirements.

## Prepare public production with enrollment and delivery closed

Target the `notification-service-production` Worker and D1 database and the `notification-apns-production` queue. Never reuse sandbox resources. Run the initial migration and Worker deployment separately with enrollment and delivery closed. Start normal operation in a separate run after initial deployment.

1. After owner approval, create a dedicated D1 database and queue. Prepare a [bootstrap Worker](../apps/api/public-bootstrap/wrangler.jsonc) with no external endpoints that returns only 404. Its only plaintext variable is `PUBLIC_PRODUCTION_BOOTSTRAP=true`. Set the APNs provider key, challenge signing key, device token encryption keyring and fingerprint key as secrets on the target Worker. Generate separate device token and challenge keys for public production. Record the APNs key selection and operating scope in the approval record.
2. Configure GitHub's `production` and `production-migrations` Environments with one designated required reviewer, main only and no administrator bypass. Separate deployment and migration credentials. Deployment needs edit access to the target Worker only, D1 read access and queue management. Migration needs edit access to the target D1 database. To verify suspension before migration, use a separate read-only token for the public Worker and queue. Store it as `PUBLIC_WORKER_READ_TOKEN` in `production-migrations`. Confirm targets and permissions before obtaining separate approval to issue tokens. Before deployment, check the public URL against Cloudflare's Worker information. Where permissions cannot be scoped to individual resources, document the permitted scope before issuance.
3. Set `CLOUDFLARE_ACCOUNT_ID`, `CF_WORKER_SUBDOMAIN`, `CF_QUEUE_ID`, `WORKER_NAME`, `D1_DATABASE_ID`, `PROD_DEVICE_TOKEN_KEY_CHECKS` and `VERIFICATION_DEVICE_TOKEN_KEY_CHECKS` as variables in both Environments. The public KCV key ID is `production`. `VERIFICATION_DEVICE_TOKEN_KEY_CHECKS` holds the KCV for the production device verification key retired on 2026-11-12 (key ID `prod-verification`). Keep this value unchanged even after removing the verification environment. Each deployment checks that public keys are distinct from sandbox and retired verification keys. Store only KCVs in variables. Never copy keys.
4. Normally leave the repository variable `PUBLIC_PRODUCTION_DEPLOY_ENABLED` false. Set it true only during the operation and launch `Public production deployment` with a SHA that passed both workflows on main. Apply the initial migration to the dedicated D1 database, then deploy the Worker in a separate run. For an existing database, follow the [production maintenance sequence](#protect-an-existing-production-database) to stop all writers before applying migrations. The workflow also reads the single version serving 100% to verify that both switches are false, and checks that the dedicated queue is empty. Session renewal, deletion, credential operations and Cron can still write to D1 under an ordinary delivery pause. For incompatible migrations, prepare and approve a separate shutdown procedure first. For the initial migration, verify the bootstrap Worker and a dedicated queue without producers or consumers. The owner must personally approve the Environment for each run.
5. Confirm `public_production_closed_deployed`, health 200, enrollment 403, dedicated bindings and an empty queue. Public App Attest uses `required` and `production`, with no invitation secret. Both switches are false. After completion, reset the deployment enablement variable to false and clean up migration credentials.

Check [RELEASE-001](https://github.com/twitter-studio/notification-docs/issues/3) for the matching distribution candidate and conditions of use.

For updates after bootstrap, confirm that the active version and Worker settings both use the expected App Attest policy and contain no retired `PUBLIC_TRIAL` binding. The workflow rejects stale configuration, including during emergency shutdown. If either check fails, investigate the drift and restore a supported configuration before retrying. TestFlight installations use the normal production enrollment and delivery switches.

### When the enrollment check returns the previous state

In a [production restart incident](https://github.com/twitter-studio/notification-service/issues/123), the old version answered an enrollment check immediately after the management API showed the new active version. Record `public_enrollment_previous_state_retry` for a valid application response indicating the previous state only when the pre-deployment settings and active version both indicated that previous enrollment state. Repeat only the enrollment check using an invalid challenge. Never repeat the deployment or migration.

- For a restart or emergency shutdown, check after 5 seconds. If the old state persists, wait another 30 seconds and check again. A closed deployment also checks the queue backlog after deployment, so retry just once after 35 seconds to stay within the 16-request limit.
- Expect an application 401 on restart and an application 403 on closure or shutdown. Do not retry for a Cloudflare 403, an unexpected response format or a network failure.
- `public_enrollment_check_failed` means the public endpoint remains unverified. Before redeploying, compare settings with the active version. Check Workers Logs for the status and responding version of `/v1/enrollments` at run time. Never reproduce raw logs or request contents.

### Start normal operation

1. Agree with the owner on the target build, scope of enrollment and delivery, and person responsible for stopping the service. Verify that the dedicated queue is empty and earlier relay events will not retry. Revoke old relay credentials as needed and check user-side subscriptions and queues. See the [start and stop procedure](https://github.com/twitter-studio/notification-docs/blob/main/docs/operations/public-notification-lifecycle.md).
2. Launch `Public production deployment` with `operation=deploy`, `public_mode=open` and `confirmation=deploy-open:<full SHA>`. The owner personally approves the `production` Environment.
3. Confirm `public_production_open_deployed`. After deployment, the workflow checks that enrollment and delivery are both true and health returns 200. It sends an invalid challenge to the enrollment endpoint and checks for an application 401. Separately check actual enrollment, verification and delivery on the target device. Restore `PUBLIC_PRODUCTION_DEPLOY_ENABLED=false` afterward.

To go back to an earlier program, see [Going back to an earlier program](#going-back-to-an-earlier-program). Use a protected deployment that can verify the current configuration.

If a run to start normal operation fails, check the active version and both switches. If normal operation took effect and must stop, use the emergency shutdown below.

### Emergency shutdown of enrollment and delivery

1. Launch the same workflow with `operation=deploy`, `public_mode=stop` and `confirmation=deploy-stop:<full SHA>`. Like every operation, it needs the passed runs of both workflows for that SHA and the program of the Swift run, which GitHub keeps for 90 days. If the head of main is older or its Swift run failed, the shutdown first needs that run again or a new commit, and the build takes up to 30 minutes. With owner approval of the `production` Environment, the stopped configuration can deploy even with jobs pending. Both the Worker settings and the sole active version must use the [Tweetbox App ID and APNs topic](../docs/adr/0016-tweetbox.md).
2. Confirm `public_production_stop_deployed`, enrollment 403 and both enrollment and delivery set to false. The stopped Worker discards retry jobs it receives. Work started before the switch and notifications already accepted by APNs may still reach devices. Check queue counts and the user-side state. Reset the deployment enablement variable to false.
