# Bounded load testing of the regular sandbox relay

## Before running

1. Obtain owner approval for the target, counts and cost.
2. Confirm that the existing sandbox uses invitation-only development mode, X and mock webhooks are disabled and both queues are empty. Keep device registrations, delivery settings and deployments unchanged throughout the test.
3. Use read-only checks to confirm that the credential is current for the test account and that the approved iPhone is its only eligible destination. Run no other delivery work concurrently.
4. Check the current Cloudflare plan, included quotas, usage and D1 counts. Stop if projected additional cost exceeds USD 1 or if required read permissions or delivery counts cannot be verified. Record Worker, D1, queue and log usage before the test.

## Run once

Call `POST /v1/notifications` on the operator's Worker. In either mode the script generates one synthetic `route_id` UUID per run and includes it in every request. Keep the route out of the ledger. A synthetic route does not test navigation to a signed-in account. Store the relay credential in a protected file and specify a new ledger file in the same protected directory.

```sh
mise exec -- node apps/api/scripts/relay-load.mjs --execute-sandbox \
  /path/to/private/relay-token.txt /path/to/private/relay-load.jsonl
```

- Check rejection of one request containing only `route_id`, acceptance of one synthetic event and deduplication of the same event, in that order. Then send the same event in 30 pairs, waiting 5 seconds before each pair. The script allows 63 requests in total, concurrency 2 and a 6-minute timeout.
- On any unexpected response, tally the in-flight pair and stop. Never retry on 429 or network errors. After interruption or failure, check operator-side processing and the queue and obtain renewed approval before rerunning with a different ledger.
- There is one new event. With one destination, expect one initial APNs attempt and at most two retries of the same queued job for transient failures. The queue delivers at least once. Monitor external counts separately from the script's HTTP limit, including redelivery on failure and other concurrent traffic.
- Record timestamps, request counts reserved before sending, HTTP statuses, decisions and server-issued request IDs in the ledger. Treat reserved requests at interruption as potentially sent even without a response. Never attach the ledger to public materials.

## Measure new event processing

A duplicate-heavy run captures little of the D1 writes or delivery cost for newly accepted events. Apply all preflight approvals and checks above to new event measurements too. Explicitly include the following counts in the approval.

```sh
mise exec -- node apps/api/scripts/relay-load.mjs --execute-sandbox-fresh \
  /path/to/private/relay-token.txt /path/to/private/fresh-relay-load.jsonl
```

- Send 12 requests to the fixed sandbox at concurrency 1. Start with one rejected request containing only `route_id`, one new event and one duplicate. Follow with 9 new events with distinct IDs at 5-second intervals. Expect 10 accepted, 1 duplicate and 1 rejected. The same 6-minute script timeout applies.
- Use only synthetic follow events. Send no content, previews or real post IDs. Make no X API calls. These results cannot measure user Worker profile lookups, webhook deduplication or encrypted DM preview processing.
- For one approved iPhone, expect 10 initial APNs sends under normal conditions. Separately monitor per-job retries on transient failure and queue redelivery as in the regular test. The 12-request HTTP limit does not cap external delivery counts.
- Stop on 429, unexpected responses or network errors without automatic retries. Before rerunning, check the queue and delivery status and obtain renewed approval.
- Count this as a measurement of new follows only after matching all 10 acceptance records and delivery results with CPU, D1, queue and logs for the same window. HTTP 202 alone cannot measure delivery or cost. The sample covers just 10 events. It cannot establish the cost of every notification for 10 users or guarantee a permanent upper bound.

## Reconcile results

1. Match the ledger against `http_request`, `notification_accepted` and `relay_delivered` on the operator's Worker. Expect 1 accepted, 61 duplicates and 1 rejected input in regular mode, or 10 accepted, 1 duplicate and 1 rejected input in new event mode. Count acceptance separately from APNs success.
2. Check APNs responses, retries and backlog in the same window. If retries occur, send no additional requests and follow them to completion or the job's one-hour expiration. Stop and follow the operating procedure if anomalies or a risk of hitting limits arise. Never purge the queue.
3. Aggregate Worker requests and CPU, D1 rows read and written, queue operations and log volume for the same window. Compare with Cloudflare pricing. State the scope and granularity of metrics that also include Cron or other traffic on the shared account. Record on-device display counts separately from APNs responses.
4. Confirm that X and mock webhooks remain disabled, both queues are empty and monitoring is active. Deduplication records for synthetic events expire under the regular retention policy. Limit reported results to counts, limits and decisions.

[Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/) · [D1 pricing](https://developers.cloudflare.com/d1/platform/pricing/) · [Queues pricing](https://developers.cloudflare.com/queues/platform/pricing/) · [Queues delivery guarantees](https://developers.cloudflare.com/queues/reference/delivery-guarantees/)
