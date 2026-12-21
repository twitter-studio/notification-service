# APNs sandbox delivery check (APNS-001)

This dedicated Worker checks whether Cloudflare Workers can send to the APNs sandbox using `fetch`. Deploy it separately from the operator's API. It uses no D1, Cron or X connection.

## What the probe sends and records

- The destination is fixed at `api.sandbox.push.apple.com` and the topic at `com.twitter-studio.Tweetbox`. The notification text is also fixed. Callers cannot supply a message or destination.
- Keep the `.p8` key on the Mac. Generate an ES256 JWT locally in Node.js and store only the signed provider token as a Cloudflare secret. An APNs JWT lasts at most one hour from issuance, independently of the 10-minute access window below.
- Use a separate probe bearer token and expiration time. The CLI creates a 10-minute window. The Worker rejects expired windows and windows longer than 15 minutes. Browser CORS access is disabled.
- Receive the device token in the request body without storing or echoing it. Disable automatic logging and tracing of requests and subrequests. Never use `wrangler tail` or debugging that prints bodies, headers or destinations.
- Do not follow redirects, retry or fall back to HTTP/1.1. Send once and return only the APNs status, a UUID-formatted `apns-id`, an allowed reason and elapsed time.
- `Response` exposes neither the HTTP version nor CPU time. Return `not_exposed` and `null` respectively. Never report elapsed time as CPU time.

## Deployment prerequisites

Obtain explicit owner approval before running the probe. Deploying from the CLI also requires approval for a one-time operational exception to the AGENTS.md rule requiring protected GitHub Environments and narrowly scoped Cloudflare credentials. Without this approval, skip the procedure below and arrange deployment through a GitHub Environment.

Approval covers creating the probe Worker, installing three short-lived secrets, sending a test notification to a physical device and deleting the Worker and temporary local files after measurement. Never send the APNs `.p8` itself to Cloudflare or GitHub. Do not create a D1 database or paid resources. Leave existing Workers untouched.

In Apple Developer, use a Sandbox, Topic Specific key restricted to Tweetbox. This key is separate from the App Store Connect API key.

## Local preparation

Run these commands in `apps/apns-probe` using the repository's pinned versions of Node.js and Wrangler.

```sh
mise exec -- pnpm typecheck
mise exec -- pnpm test
mise exec -- pnpm build
```

Keep the `.p8`, short-lived secrets and device token files outside Git in a directory with mode 0700 and files with mode 0600. The CLI refuses to write secrets inside Git, overwrite existing files or use secret files readable by other users. Never collect a real device token through logs or chat. Wait until you have a secure way to retrieve it before sending.

## Run only after approval

The Worker initially rejects requests because it has no secrets.

```sh
mise exec -- pnpm exec wrangler deploy --config wrangler.jsonc
```

Verify that the deployed `*.workers.dev` origin belongs to the probe Worker in the intended account. Set `APNS_KEY_PATH`, `APNS_KEY_ID` and `APNS_TEAM_ID` locally. Pass only the path to the private key file on the command line. Never pass the key itself.

```sh
APNS_PROBE_DIR=$(mktemp -d)
mise exec -- node scripts/probe.mjs prepare \
  --private-key "$APNS_KEY_PATH" --key-id "$APNS_KEY_ID" --team-id "$APNS_TEAM_ID" \
  --out "$APNS_PROBE_DIR/credentials.json"
mise exec -- pnpm exec wrangler secret bulk "$APNS_PROBE_DIR/credentials.json" --config wrangler.jsonc
```

The `secret bulk` command also updates the live Worker. The CLI never prints secret values to standard output. Reuse the same file throughout a test window to avoid repeatedly generating provider tokens.

Set `APNS_DEVICE_TOKEN_FILE` to the path of a local file with mode 0600 containing `{"device_token":"lowercase hexadecimal digits"}`. Keep the token out of command arguments, environment variable values, URLs, screenshots and logs.

```sh
mise exec -- node scripts/probe.mjs send \
  --origin "$APNS_PROBE_ORIGIN" --credentials "$APNS_PROBE_DIR/credentials.json" \
  --token-file "$APNS_DEVICE_TOKEN_FILE"
```

`send` rejects extra origin paths, query strings, HTTP and HTTP redirects. It never prints request contents. It validates the response types and drops undeclared fields before printing the result. An exit code of 0 confirms only that APNs returned 200. It cannot confirm delivery to a device. Other APNs statuses and network failures produce a nonzero exit code.

## Record the STOP/GO decision

Record the following in issue #7 without any secrets.

- Deployed commit, run time, target sandbox and topic.
- Response request ID, APNs status, `apns-id`, reason and elapsed time.
- Whether the notification appeared on a real device. HTTP 200 alone does not establish delivery.
- The fact that the HTTP version was not directly observable. APNs requires HTTP/2, so acceptance by the direct sandbox endpoint followed by delivery to the device supports an inference that the connection used HTTP/2.
- CPU time observed in Cloudflare Analytics, including the time window, request count and aggregation method. If unavailable, mark CPU time as unmeasured and leave it open in the STOP/GO checklist.

If the notification never arrives, keep APNS-001 open and write an ADR comparing this approach with a relay that can explicitly select HTTP/2. Never silently fall back to HTTP/1.1.

After recording the measurements, delete the approved probe Worker. Also delete local files containing short-lived secrets or the device token. Keep the original `.p8` outside Git in a location readable only by its owner.

```sh
mise exec -- pnpm exec wrangler delete --config wrangler.jsonc
```

## References

- [HTTP/2 and TLS requirements for APNs connections](https://developer.apple.com/documentation/usernotifications/establishing-a-connection-to-apns)
- [APNs JWTs and refresh intervals](https://developer.apple.com/documentation/usernotifications/establishing-a-token-based-connection-to-apns)
- [APNs requests and headers](https://developer.apple.com/documentation/usernotifications/sending-notification-requests-to-apns)
- [Cloudflare Workers logs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/)

This Worker serves only as a probe. APNS-002 will use the delivery results to implement ongoing JWT renewal, device ownership verification, invalidation on 410, regular notification delivery and rate limits.
