# ADR-0003: Node.js version, pnpm installation and Workers compatibility

Status: Accepted / 2026-11-04

Note (2026-12-24): The Swift workflow and the deployment workflows set up Node.js too. Update them with `mise.toml` and `ci.yml`.

## Context

The design (§8) calls for the current supported LTS version of Node.js and installation of pnpm via Corepack. In November 2026 we confirmed that Node.js 26 had entered Active LTS (26.13.0, 2026-10-28) and 24 was in Maintenance LTS.

## Decision

- Use Node.js 26 (Active LTS). Pin it in `mise.toml` locally and in `node-version` for `actions/setup-node` in CI. Keep both in sync manually because Dependabot updates neither.
- Install pnpm with mise locally and `pnpm/action-setup` in CI. The action reads `packageManager` from `package.json`.
- The `compatibility_date` in `wrangler.jsonc` is later than 2026-08-04, so `nodejs_compat` is enabled by default. Use web standard APIs such as Web Crypto and avoid dependencies on Node.js APIs.

## Alternatives considered

- Installing pnpm via Corepack would require a separate installation, duplicating mise's role. Node.js stopped bundling Corepack in version 25.
- Node.js 24 did not meet the design's requirement for the current LTS.

## Consequences

- When upgrading Node.js, update `mise.toml` and `.github/workflows/ci.yml` together.
