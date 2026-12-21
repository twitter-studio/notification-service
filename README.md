# notification-service

Tweetbox's notification relay API receives events from users' Workers and sends them to registered devices through APNs. See `docs/design/` in notification-docs for the design.

The API runs on Cloudflare Workers (`*.workers.dev`) with Hono and `@hono/zod-openapi`. D1 stores registrations. See [ADR-0016](docs/adr/0016-tweetbox.md) for the App ID and APNs topic required for delivery.

## Repository layout

- `apps/api` contains the Hono Worker, its `wrangler.jsonc` configuration and tests in `apps/api/test/`.
- `packages/db` contains the Drizzle schema for D1, migrations (`migrations/`) and database access functions.
- `packages/*` is where additional packages such as API contracts (OpenAPI schemas) belong.
- `docs/adr` contains architecture decision records for this API.

## Development

`mise.toml` pins the Node.js and pnpm versions.

```sh
pnpm install --frozen-lockfile
pnpm lint        # Biome
pnpm typecheck   # wrangler types --check and tsc
pnpm test        # Vitest running on workerd
pnpm build       # wrangler deploy --dry-run (no deployment)
pnpm --filter @notification-service/api dev   # Run locally (http://localhost:8787/health)
```

After changing `wrangler.jsonc` or `apps/api/.dev.vars.example`, regenerate types with `pnpm --filter @notification-service/api types`. Keep local secrets in `apps/api/.dev.vars` and never commit it.

Obtain owner approval before deploying to production or preview. Keep Cloudflare credentials and secrets out of this repository.

See [ADR-0011](docs/adr/0011-apns-delivery.md) for APNs delivery and delayed retries.

## Security and operations

See [SECURITY.md](SECURITY.md) for reporting instructions and [ops/deployment.md](ops/deployment.md) for the deployment approval process and required configuration. Some additional operator resources link to private repositories. Publishing this code does not open registration for the live service or enable production operations.
