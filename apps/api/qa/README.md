# Isolated fault testing on Cloudflare

This configuration checks the outstanding QA-001 gates. It never connects to the operator's Worker, D1 or queue. It adds no endpoints to the regular `wrangler.jsonc`.

## Test boundaries

- Use one Worker, one D1 database and one queue, each named `notification-qa-faults`. The initial D1 ID is invalid. Obtain owner approval before creating resources, applying migrations or deploying.
- Use `ApnsClient` and `ApnsPushGateway` in `src/apns`. They are the TypeScript gateway that the relay had before it moved to Swift ([ADR-0017](../../../docs/adr/0017-swift-wasm.md)), so these tests no longer run the code that is deployed. Rewrite them to run the Swift program before relying on a new result. Always replace the transport with synthetic responses in the same process. Never send to Apple, X or real devices. Do not copy keys, databases or queues from the live service.
- Generate a dedicated synthetic P-256 key, encryption key, fingerprint key and admin token. Store them as Cloudflare secrets. Fix the topic at `com.twitter-studio.NotificationQALab`, the Key ID at `TESTKEY001` and the Team ID at `TESTTEAM01`. Never print secret values.
- `QA_ADMIN_TOKEN` consists of `qa_` followed by 43 base64url characters. Accept it only as a Bearer token in the Authorization header. Never put it in a URL. Before starting, set `QA_DEADLINE` in Unix milliseconds to expire within two hours. The default of 0 disables the test.
- A single D1 row allows `POST /start` to run once, even if it fails partway through. `GET /results` returns only synthetic case names, statuses, times, device states and isolate counts. It omits tokens, JWTs, ciphertext and identifiers.
- Limit HTTP traffic to roughly 120 requests per minute in total and CPU time to one second. Set queue batch size, concurrency and retries to 1 each. Acknowledge expired synthetic jobs without processing them.

## Cases and expected outcomes

| Case                           | Synthetic response and expected behavior                                                                                     |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------- |
| sent                           | Initial 200, no retry                                                                                                        |
| recover429                     | Initial 429, then 200 on a queued retry after 60–65 seconds                                                                  |
| exhaust503                     | Initial 503, then 503 after 900–989 seconds, then a final 503 after another 1800–1979 seconds                                |
| disabled / revoked / rotated   | After an initial 429, disable the device, revoke the credential or rotate the token. Discard the queued job without sending. |
| bad-token400 / unregistered410 | Mark the device as invalidated on the first response and enqueue nothing.                                                    |

If the queue's at-least-once delivery produces duplicates, record the actual attempts without adjusting them to match expectations. Also record the JWT iat and isolate count. Leave the multiple-isolate gate open unless you observe more than one isolate. These synthetic tests check how the service classifies APNs responses. They cannot establish an Apple outage or delivery to a real device.

## Run and clean up

1. Run `mise exec -- pnpm lint`, `pnpm typecheck`, `pnpm test` and `pnpm build` locally. From the API directory, check this configuration with `pnpm exec wrangler deploy --config qa/wrangler.jsonc --dry-run`. Local tests run on workerd, apply generated migrations to isolated D1 and use real queue batches. They skip real-time waits and do not deploy to Cloudflare.
2. After approval, check for resources with the same name. Create the queue with a retention period of 86400 seconds. Set the D1 ID only in a dedicated temporary configuration. Apply only `qa/migrations` to the new database. Do not use the regular API migration command.
3. Before deploying, verify the fixed names, dedicated ID, queue, synthetic key labels and deadline. Handle `.dev.vars` and secret values in files with mode 0600 in a directory with mode 0700 outside the repository. Do not reuse the regular API's local `.dev.vars`.
4. Call start once. Limit polling of results and load traffic together to 100 requests and at most 5 concurrent requests. Save only the results, with no other response bodies or raw logs. Expect 8 initial synthetic APNs attempts and normally 3 queued retries. Check aggregate D1 reads and writes, queue wait times and CPU usage. Stop on failure without adding requests.
5. After about 50 minutes, check the final results and confirm that the queue is empty. Delete the Worker, queue and D1 database in that order. Delete only the IDs recorded at creation. Record any failed deletion as a failure. Remove synthetic secrets from protected files too.

## Costs and outstanding gates

Keep the existing plan. Usage across the account may incur charges, so there is no guarantee of a free test. Before creating resources, check existing resource counts and current prices for [Workers](https://developers.cloudflare.com/workers/platform/pricing/), [D1](https://developers.cloudflare.com/d1/platform/pricing/) and [Queues](https://developers.cloudflare.com/queues/platform/pricing/). The request limits and deadline constrain this test only. They do not cap the account's bill.

This small test cannot establish capacity for a larger invitation pool. Record actual CPU, D1 and queue usage. Before expanding invitations, use a separate gate to estimate costs from projected volumes. The initial configuration prevents remote testing.
