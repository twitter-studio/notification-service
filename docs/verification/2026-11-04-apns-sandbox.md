# APNS-001: Delivery from Workers to the APNs sandbox

On 2026-11-04 we confirmed delivery to a physical device through a one-time CLI deployment approved by the owner. We inferred HTTP/2 compatibility from the observations below because we could not retrieve the HTTP version directly.

Decision: **GO**. Implement direct delivery from Workers in APNS-002.

## Test configuration

- Service commit `914120058dd0a1c6850b5c22e78ea1bd34406a00` ([PR #25](https://github.com/twitter-studio/notification-service/pull/25)).
- iOS commit `8ba784fd6afff9aaef5e04505e6251096748049e` ([Tweetbot PR #391](https://github.com/twitter-studio/tweetbox/pull/391)). An iPhone 16 ran an automatically signed Debug build with a sandbox token and notification permission granted.
- Worker `notification-apns-probe` ran with Wrangler 4.156.0 and the mise-pinned Node.js and pnpm versions.
- Deployment version `f108e898-de1c-4eef-bebe-ec551468d105`. We then configured three short-lived secrets and sent the request.
- APNs destination `api.sandbox.push.apple.com` and topic `com.twitter-studio.Tweetbot`.
- The APNs key was Sandbox, Topic Specific and restricted to Tweetbot. The `.p8` stayed on the Mac. Only a locally signed provider token went to the Worker.
- The test window was 10 minutes with no automatic retries. We added no D1, Cron, X connection or paid resources. Logging and tracing were disabled for requests and subrequests.

See the [probe Worker README](../../apps/apns-probe/README.md) and [iOS token collection procedure](https://github.com/twitter-studio/tweetbox/blob/main/docs/push-registration.md) for reproduction steps. This CLI deployment approval excludes the regular operator API and any future reruns.

## Observations

| Measurement                             | Result                                                                                     |
| --------------------------------------- | ------------------------------------------------------------------------------------------ |
| Send start                              | 2026-11-04 04:13:30.898 UTC (13:13:30.898 JST)                                             |
| APNs status                             | 200                                                                                        |
| Request ID / apns-id                    | `ec3417e1-2d2d-4bd5-8dc6-27566bd77633`                                                     |
| APNs reason                             | None                                                                                       |
| Elapsed time to APNs response           | 473 ms measured in the Worker. CPU time and time to device delivery are separate measures. |
| Device receipt                          | Owner saw the test notification on the iPhone 16                                           |
| HTTP version                            | Unavailable from `Response` (`not_exposed`)                                                |
| CPU time                                | Both P50 and P99 were 5.846 ms (raw value 5846 µs)                                         |
| Workers requests / subrequests / errors | 1 / 1 / 0                                                                                  |

We obtained CPU time from `workersInvocationsAdaptive` in the Cloudflare GraphQL Analytics API for `scriptName = notification-apns-probe` between 04:13:00 and 04:14:00 UTC. The query returned one `success` row at 04:13:31 UTC for one request. Retrieval time was 04:14:03 UTC. P50 and P99 are aggregates including this single request. They cannot establish performance over repeated runs or estimate normal operating costs.

An additional schema query for units hit the Analytics budget limit. We confirmed the units using Cloudflare's official Prometheus exporter, which converts the same quantile from microseconds to seconds (see references below). Dividing 5846 µs by 1000 gave 5.846 ms.

## HTTP/2 assessment and limitations

Apple's provider API requires HTTP/2 and TLS. The deployed Worker sent directly to the sandbox endpoint, received 200 and reached a physical device. There was no intermediate push service or HTTP/1.1 fallback. This observation supports HTTP/2 compatibility between Workers and APNs beyond what the general `fetch` specification alone establishes.

We observed neither HTTP/2 negotiation itself nor packets. This was one sandbox delivery. Production keys and topics, long-term JWT renewal, concurrency, retries on failure and sustained delivery quality remain for APNS-002 and QA-001.

## Cleanup

- After measurement, `wrangler delete --config wrangler.jsonc --force` returned `Successfully deleted notification-apns-probe`.
- We removed the Mac's temporary directory containing the provider token, probe bearer, expiration, device token and collection UUID. A normal app launch also removed the collection file on the device.
- The `.p8` remains outside Git on the Mac in a file with mode 0600 under a directory with mode 0700.
- All other Workers were unchanged. The operator's API had yet to be deployed.

## References

- [Apple APNs connection requirements](https://developer.apple.com/documentation/usernotifications/establishing-a-connection-to-apns)
- [Apple APNs JWTs](https://developer.apple.com/documentation/usernotifications/establishing-a-token-based-connection-to-apns)
- [Cloudflare Workers metrics queries in GraphQL](https://developers.cloudflare.com/analytics/graphql-api/tutorials/querying-workers-metrics/)
- [Cloudflare's official exporter conversion of CPU quantiles from microseconds](https://github.com/cloudflare/cloudflare-prometheus-exporter/blob/e7ff2ccb9f86cd0ef01cf021c37b75db1448d827/src/cloudflare/client.ts#L627-L637)
