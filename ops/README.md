# Restore the Tweetbox production monitors

The four [relay templates](notification-monitors.json) target `notification-service-production`. The fifth monitor uses the [Worker template](https://github.com/twitter-studio/notification-worker/blob/main/ops/worker-monitor.json). All templates are disabled in Git. The live monitors are managed separately in Cloudflare.

| Production policy                           | Lookback   | Trigger                                                                                                                                        |
| ------------------------------------------- | ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| Tweetbox production critical                | 5 minutes  | APNs 403, exhausted retries, unavailable queue metrics, or a nonempty queue with a backlog aged at least 55 minutes                            |
| Tweetbox production http-rate               | 5 minutes  | HTTP 5xx at least 5 and 5%, 401 and 403 combined at least 20 and 10%, or 429 at least 10 and 20%                                               |
| Tweetbox production apns-rate               | 5 minutes  | APNs 5xx at least 5 and 5%, or 429 at least 5 and 10%                                                                                          |
| Tweetbox production queue-heartbeat-missing | 10 minutes | No relay queue heartbeat                                                                                                                       |
| Tweetbox production worker critical         | 10 minutes | No Worker heartbeat or at least one [event requiring attention](https://github.com/twitter-studio/notification-worker/blob/main/ops/README.md) |

## Restore a missing monitor

1. Check the production account and existing monitors in Cloudflare under **Observability → Monitors**. Compare names, Worker scope, SQL, thresholds, timing, destinations and enabled state. Restore only missing policies. Preserve existing recipients and never overwrite a live monitor with a disabled template.
2. Make a private working copy. Replace `ACCOUNT_ID` with the verified 32-character hexadecimal account ID and `ALERT_EMAIL` with the approved recipient. For the Worker template, also replace `WORKER_NAME` with `notification-worker` and set the policy name to `Tweetbox production worker critical`.
3. Validate the SQL with the dashboard preview. Check the returned numeric value and confirm that the correct Worker is emitting logs and queue heartbeats. Evaluate every five minutes and repeat notifications hourly. Check the lookback and operator for each policy. Only the missing relay heartbeat uses a threshold below 1. The other four trigger at 1 or higher.
4. Save and enable the validated monitor. Reload the list and verify all five policies are enabled. For a notification test, agree on the recipients and message count with the owner first. Check send history and receipt separately.

Keep credentials and filled-in templates out of Git, logs and command arguments. Obtain owner approval before changing permissions or expiration.

## Aggregation scope

Fix the account, Worker and time window in SQL. Return only one numeric field called `value`. Normally evaluate a five-minute window every five minutes and repeat notifications hourly. Use a ten-minute window for a missing queue heartbeat. Wait for the first heartbeat before enabling that monitor.

Service #35 tracks SQL limitations on conditional aggregation over JSON. Directly summable 0/1 counters implement the same count and percentage checks as the CLI. The SQL API applies sampling weights when aggregating, so results may differ from exact counts.

The isolated fault tests that measured CPU, D1 and queue usage and checked retry behavior ran the TypeScript gateway and were removed with it ([ADR-0017](../docs/adr/0017-swift-wasm.md)). A notification 200, a healthy evaluation window or a successful test email alone cannot establish automatic retries during failures or satisfy release requirements.

For routine deployment and recovery, see the [GitHub Environment deployment procedure](deployment.md).
