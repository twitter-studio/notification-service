# ADR-0001: Use Biome for linting and formatting

Status: Accepted / 2026-11-04

## Context

The design (§8) requires a choice between ESLint and Biome and an ADR documenting that choice.

## Decision

Use Biome (`@biomejs/biome`) for linting and formatting. Configure it in `biome.json`.

## Alternatives considered

- ESLint and Prettier offer many plugins, including type-aware rules, but require two tools, two configurations and more dependencies. The current codebase is small enough to do without type-aware rules. Revisit the decision if they become necessary.

## Consequences

- CI runs `pnpm lint` (`biome check .`). Use `pnpm format` for formatting.
- Exclude `worker-configuration.d.ts` because `wrangler types` generates it.
