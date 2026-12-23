# ADR-0002: Run tests in the Workers runtime

Status: Accepted / 2026-11-04

Note (2026-12-24): The relay moved to Swift ([ADR-0017](0017-swift-wasm.md)) and no longer uses Hono. The tests still run in workerd, against the compiled program.

## Context

The design (§8) calls for `@cloudflare/vitest-pool-workers` or Cloudflare's current official testing package. In November 2026 we confirmed that Cloudflare had deprecated `@cloudflare/vitest-pool-workers` and renamed it to `@cloudflare/vitest-plugin`.

## Decision

Register `cloudflareTest` from `@cloudflare/vitest-plugin` as a Vitest plugin and run tests on workerd (Miniflare). Invoke the Worker through `exports` from `cloudflare:workers`.

## Alternatives considered

- Running only Hono's `app.request()` on Node.js is fast, but tests could pass using APIs that differ from those in production (workerd).

## Consequences

- Keep `compatibility_date` in `wrangler.jsonc` at or before the latest date supported by the plugin's bundled workerd. A later date prevents the test runtime from starting. Upgrade Wrangler and the plugin together using releases from around the same time.
