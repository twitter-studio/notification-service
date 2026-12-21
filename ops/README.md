# Notification Worker monitor definitions

`notification-monitors.json` defines Cloudflare Monitors for the QA-001 notification Worker only. It contains no credentials or email destinations. At deployment, replace `ALERT_EMAIL` with the owner-approved destination.

## Apply the definitions

- Use `POST /accounts/{account_id}/alerting/v3/policies` with type `custom_analytics` and source `sql_api`. Put SQL in the string array `filters.selectors`. Specify the short window and evaluation interval as duration strings such as `5m`. Strings of seconds alone are invalid.
- Definitions start disabled. Validate the SQL through `POST /analytics/sql` on the same account. Confirm that live logs contain the required numeric counters and queue heartbeat before enabling.
- Before updating an existing definition of the same name, match its type, SQL, target account and Worker. Preserve unrelated monitors and destinations. Never overwrite a running policy with the disabled reference definition as-is.
- Test notifications with `POST /accounts/{account_id}/alerting/v3/policies/{policy_id}/test`. Use only owner-approved destinations and counts. Check acceptance, send history and actual receipt separately.
- Keep credentials out of command arguments, source, Git and output. Obtain owner approval before changing permissions or expiration.

## Aggregation scope

Fix the account, Worker and time window in SQL. Return only one numeric field called `value`. Normally evaluate a five-minute window every five minutes and repeat notifications hourly. Use a ten-minute window for a missing queue heartbeat. Wait for the first heartbeat before enabling that monitor.

Service #35 tracks SQL limitations on conditional aggregation over JSON. Directly summable 0/1 counters implement the same count and percentage checks as the CLI. The SQL API applies sampling weights when aggregating, so results may differ from exact counts.

Use the [isolated fault tests](../apps/api/qa/README.md) to measure CPU, D1 and queue usage and check retry behavior. A notification 200, a healthy evaluation window or a successful test email alone cannot establish automatic retries during failures or satisfy release requirements.

For routine deployment and recovery, see the [GitHub Environment deployment procedure](deployment.md).
