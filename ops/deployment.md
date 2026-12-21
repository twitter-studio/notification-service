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

The operator's Worker and D1 database are named `notification-service`. The queue is `notification-apns-retries`. Keep invitation-only enrollment and the development environment. PR #75 retired the App Attest `bundleVersions` setting, which the current runtime rejects. For a regular sandbox update, check that mode, environment and App ID match and any legacy allowed versions are valid. Then deploy the current configuration without the retired field. Do not carry legacy allowed versions forward (#88). Before deployment permit only additions that preserve existing KCVs. After deployment require an exact match with the target configuration.

Limit the `sandbox` token to Worker Editor access for the target account and Worker, updates to the existing queue consumer and necessary D1 Read access. Grant the `sandbox-migrations` token only Edit access to the target D1 database. Give it no write access to Workers or Queues. Restrict scopes to individual resources where supported and confirm them on the actual token issuance screen.

Store only the Cloudflare token in the `CLOUDFLARE_API_TOKEN` Environment secret. Use separate tokens for operator and user deployments and for deployments and migrations. Keep APNs keys, X credentials, relay credentials and encryption keys on Cloudflare. Never duplicate them in GitHub. If permissions are insufficient or a plan change is necessary, stop without widening the scope.

## Switching to Tweetbox

Updating this repository leaves the running notification service unchanged. Use the existing procedure for initial deployments. Follow these steps only to switch the [App ID and APNs topic](../docs/adr/0016-tweetbox.md) together in an environment running the previous app.

1. Obtain owner approval. Disconnect each device in the previous app and confirm cleanup of the relevant subscriptions and notification registrations while you can still match the old subscription tags. Keep delivery paused on the user's Worker. In production, first use `public_mode=stop` and `confirmation=deploy-stop:<full SHA>` to stop enrollment and delivery with the old IDs and clear the trial. Verify that both relay and user queues are empty.
2. Match the App ID in Apple Developer and the signed app. Prepare APNs signing settings for the Tweetbox topic in each environment. Update Cloudflare's `APNS_PROVIDER_KEYS` using an approved method. The workflow checks only that the secret exists. Never copy values into logs or GitHub.
3. Obtain separate approvals for the sandbox and then production. Perform the same maintenance and schema checks as for a regular update. Start a manual run with `operation=deploy` and `confirmation=deploy-tweetbox:<full SHA>`. In production set `public_mode=closed` and leave trial inputs blank. Keep this operation separate from initial deployment, starting enrollment or delivery, emergency shutdown and D1 migration.
4. Before deployment, verify the old App ID and topic both in Worker settings and in the single active version serving 100% of traffic. After deployment, require the new settings in both. On failure, inspect the active version, settings and queue. Never repeat cutover in an environment that already switched. Regular deployments require the new IDs in both settings and active version. Switching back from the new IDs to the old ones is unsupported.
5. After sandbox verification, deploy to production with enrollment and delivery closed. Obtain separate approval to start normal operation. Update the user's Worker, re-enroll and reconnect in Tweetbox, and verify that only the new app receives notifications.

## Regular updates

Wait for successful push CI on the target SHA on main. Confirm unsubscription, stopped sends and queue count and bytes both at zero. Never purge the queue to empty it. Start a manual run from main with the full SHA in `target_sha` and `deploy:<full SHA>` in `confirmation`. Check the maintenance confirmation, select deploy as the operation and check the schema confirmation. The designated reviewer checks the SHA, settings and scope of the pause before personally approving the Environment.

Success reports `sandbox_deployed` and the active version. The workflow verifies vars, secret names, bindings, one version serving 100%, an empty queue, Cron and health. Separately check that heartbeat and alerts remain in place. Health alone cannot prove notification delivery.

Re-run jobs is rejected for failed runs. Check the actual active version, settings and queue, then start a new manual run with fresh approval. A failed run may already have deployed. There is no automatic rollback.

### Rollout order for follower profiles

In each environment, update the [relay API with display name and profile image support](../docs/adr/0009-relay-notifications.md) and the retry consumer first. Verify the running version before updating the user's Worker. If the older relay API returns 422, the new Worker retries with the same event ID and omits `follower_name` and `follower_image`. On another 422 it also omits the username, within the attempt limit. The older relay cannot deliver display names or images. Username-only notifications from older Workers remain supported. The connection test uses the same stock text as before, so it cannot verify profile display.

## D1 migration

Review SQL, the target D1 database and compatibility with the previous code. Confirm the recovery point and that all writes have stopped, including those from the app, relay, Cron and consumer. Keep database contents and backups out of CI logs. In a separate run select operation=migrate, enter `migrate:<full SHA>` and confirm maintenance and backup. The designated reviewer personally approves `sandbox-migrations`.

After `migration_applied`, verify migration status and integrity through a protected administrative channel. Then update the Worker in a separate run. The reviewer must check write suspension and backups as prerequisites. The workflow cannot verify every writer or recovery contents. Database restoration can also reverse valid updates, deletions and revocations, so obtain separate approval for its impact before restoring.

## Additional operations documentation

[notification-docs](https://github.com/twitter-studio/notification-docs/blob/main/docs/operations/recovery.md) contains detailed operator procedures for incidents, key rotation and deletion. These private materials are available only to administrators with access. Publishing code is separate from approving live service enrollment and public operation.

See [GitHub Environments](https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/manage-environments) and [Cloudflare permissions](https://developers.cloudflare.com/workers/authorization/workers/) for the underlying requirements.

## Prepare public production with enrollment and delivery closed

Target the `notification-service-production` Worker and D1 database and the `notification-apns-production` queue. Never reuse sandbox resources. Run the initial migration and Worker deployment separately with enrollment and delivery closed. Start normal operation in a separate run after initial deployment.

1. After owner approval, create a dedicated D1 database and queue. Prepare a [bootstrap Worker](../apps/api/public-bootstrap/wrangler.jsonc) with no external endpoints that returns only 404. Its only plaintext variable is `PUBLIC_PRODUCTION_BOOTSTRAP=true`. Set the APNs provider key, challenge signing key, device token encryption keyring and fingerprint key as secrets on the target Worker. Generate separate device token and challenge keys for public production. Record the APNs key selection and operating scope in the approval record.
2. Configure GitHub's `production` and `production-migrations` Environments with one designated required reviewer, main only and no administrator bypass. Separate deployment and migration credentials. Deployment needs edit access to the target Worker only, D1 read access and queue management. Migration needs edit access to the target D1 database. To verify suspension before migration, use a separate read-only token for the public Worker and queue. Store it as `PUBLIC_WORKER_READ_TOKEN` in `production-migrations`. Confirm targets and permissions before obtaining separate approval to issue tokens. Before deployment, check the public URL against Cloudflare's Worker information. Where permissions cannot be scoped to individual resources, document the permitted scope before issuance.
3. Set `CLOUDFLARE_ACCOUNT_ID`, `CF_WORKER_SUBDOMAIN`, `CF_QUEUE_ID`, `WORKER_NAME`, `D1_DATABASE_ID`, `PROD_DEVICE_TOKEN_KEY_CHECKS` and `VERIFICATION_DEVICE_TOKEN_KEY_CHECKS` as variables in both Environments. The public KCV key ID is `production`. `VERIFICATION_DEVICE_TOKEN_KEY_CHECKS` holds the KCV for the production device verification key retired on 2026-11-12 (key ID `prod-verification`). Keep this value unchanged even after removing the verification environment. Each deployment checks that public keys are distinct from sandbox and retired verification keys. Store only KCVs in variables. Never copy keys.
4. Normally leave the repository variable `PUBLIC_PRODUCTION_DEPLOY_ENABLED` false. Set it true only during the operation and launch `Public production deployment` with a SHA that passed CI on main. Apply the initial migration to the dedicated D1 database, then deploy the Worker in a separate run. Before migrating an existing public environment, stop enrollment and delivery in a separate run and verify that writers and the queue have stopped. The workflow also reads the single version serving 100% to verify that both switches are false and no trial remains, and checks that the dedicated queue is empty. Session renewal, deletion, credential operations and Cron still write to D1 in the stopped configuration. For incompatible migrations, prepare and approve a separate shutdown procedure first. For the initial migration, verify the bootstrap Worker and a dedicated queue without producers or consumers. The owner must personally approve the Environment for each run.
5. Confirm `public_production_closed_deployed`, health 200, enrollment 403, dedicated bindings and an empty queue. Public App Attest uses `required` and `production`, with no invitation secret. Both switches are false. After completion, reset the deployment enablement variable to false and clean up migration credentials.

Check [RELEASE-001](https://github.com/twitter-studio/notification-docs/issues/3) for the matching distribution candidate and conditions of use.

### Internal TestFlight device test

1. Agree with the owner on the build, device and end time. Generate an invitation code from 32 random bytes encoded as unpadded Base64URL. Save it in a protected file and give it to the test device operator.
2. Start `deploy` in `Public production deployment` with `public_mode=closed`. Set `trial_until` to a UTC end time within two hours. Set `trial_invite_hash` to the unpadded Base64URL encoding of the SHA-256 digest of the invitation code string. The owner approves the `production` Environment. Before deploying, the workflow checks that regular enrollment and delivery are closed, D1 has no registrations and the queue is empty.
3. Confirm `public_production_trial_deployed`. Enter the invitation code on the device and check App Attest enrollment, proof of device possession and a test notification. Only one new enrollment is allowed. After the deadline, new enrollment and new APNs sends stop. Notifications APNs has already accepted may still reach the device.
4. After testing, confirm the queue is empty and launch a closed deployment with blank trial inputs. After personal approval, verify enrollment 403, removal of `PUBLIC_TRIAL` and `PUBLIC_PRODUCTION_DEPLOY_ENABLED=false`.

If enrollment completed in the previous trial and you need to retry verification or test notifications, use the same build and device. Set `trial_resume=true` and `trial_until` and leave `trial_invite_hash` blank. The workflow verifies one prior enrollment and checks that both the production App Attest App ID and the device's APNs topic belong to Tweetbox. Retest delivery is limited to verification for the registered APNs token and in-app test notifications. The HTTP endpoint rejects relay requests and the queue discards relay retries.

To test live X mentions and replies, add `trial_relay_credential_id` to the same retest inputs. The workflow verifies that the credential belongs to the enrolled account and the device has completed verification. Relay only mentions and replies for that credential. Enforce this in both HTTP and queue handling. After testing, restore the regular closed configuration and revoke the trial relay credential from the app.

### When the enrollment check returns the previous state

In a [production restart incident](https://github.com/twitter-studio/notification-service/issues/123), the old version answered an enrollment check immediately after the management API showed the new active version. Record `public_enrollment_previous_state_retry` for a valid application response indicating the previous state only when the pre-deployment settings and active version both indicated that previous enrollment state and there was no trial. Repeat only the enrollment check using an invalid challenge. Never repeat the deployment or migration.

- For a restart or emergency shutdown, check after 5 seconds. If the old state persists, wait another 30 seconds and check again. A closed deployment also checks the queue backlog after deployment, so retry just once after 35 seconds to stay within the 16-request limit.
- Expect an application 401 on restart and an application 403 on closure or shutdown. Do not retry for a Cloudflare 403, an unexpected response format or a network failure.
- `public_enrollment_check_failed` means the public endpoint remains unverified. Before redeploying, compare settings with the active version. Check Workers Logs for the status and responding version of `/v1/enrollments` at run time. Never reproduce raw logs or request contents.

### Start normal operation

1. Agree with the owner on the target build, scope of enrollment and delivery, and person responsible for stopping the service. Verify that the dedicated queue is empty and earlier relay events will not retry. Revoke old relay credentials as needed and check user-side subscriptions and queues. See the [start and stop procedure](https://github.com/twitter-studio/notification-docs/blob/main/docs/operations/public-notification-lifecycle.md).
2. Launch `Public production deployment` with `operation=deploy`, `public_mode=open` and `confirmation=deploy-open:<full SHA>`. Leave trial inputs blank. The owner personally approves the `production` Environment.
3. Confirm `public_production_open_deployed`. After deployment, the workflow checks that enrollment and delivery are both true and health returns 200. It sends an invalid challenge to the enrollment endpoint and checks for an application 401. Separately check actual enrollment, verification and delivery on the target device. Restore `PUBLIC_PRODUCTION_DEPLOY_ENABLED=false` afterward.

After removal of the build allowlist, older workflows cannot validate the running configuration before deployment. For rollback, prepare a protected deployment that can verify the current settings.

If a run to start normal operation fails, check the active version and both switches. If normal operation took effect and must stop, use the emergency shutdown below.

### Emergency shutdown of enrollment and delivery

1. Launch the same workflow with `operation=deploy`, `public_mode=stop` and `confirmation=deploy-stop:<full SHA>`. Leave trial inputs blank. With owner approval of the `production` Environment, the stopped configuration can deploy even with jobs pending. Both the Worker settings and the sole active version must have the same known App ID and topic pair. Preserve the old IDs before cutover or the new IDs afterward.
2. Confirm `public_production_stop_deployed`, enrollment 403, both enrollment and delivery set to false and removal of any trial. The stopped Worker discards retry jobs it receives. Work started before the switch and notifications already accepted by APNs may still reach devices. Check queue counts and the user-side state. Reset the deployment enablement variable to false.
