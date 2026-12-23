# notification-service agent guidelines

The first section copies the shared guidance from `twitter-studio/.github/AGENTS.md` at commit `11c3ff9`. [Repository guidelines](#repository-guidelines-for-notification-service) follow the shared rules.

The source of truth is `twitter-studio/.github/AGENTS.md`. Copy the shared guidance into each repository's `AGENTS.md` alongside its own rules and verification commands. A link alone is insufficient. See [Files to copy into each repository](#files-to-copy-into-each-repository). If a repository needs a different rule, explain why alongside that rule.

## Repositories

- `tweetbox` is the iOS and macOS app. A background WKWebView reads data from x.com for native UIKit and AppKit views. The app does not use the official X API. See `tweetbox/AGENTS.md` for app-specific guidance.
- `notification-service` hosts the notification relay API using Hono, Cloudflare Workers, D1, and APNs.
- `notification-worker` is a template users deploy to their own Cloudflare accounts to forward X events to the relay.
- `notification-docs` contains architecture decision records (ADRs), design documents, setup instructions, and operational runbooks.

The design documents in `notification-docs/docs/design/` define the notification architecture. The operator neither collects X API credentials nor maintains an X API contract.

## Development workflow

1. Read the issue's acceptance criteria, dependencies, related PRs, and ADRs. Identify overlapping work and blockers.
2. Check current official documentation for Cloudflare, APNs, X, packages, and other external dependencies. State what you could not verify.
3. Implement the change and ask a separate agent with an independent context to review it. A self-review alone is insufficient.
4. Get a separate security review for changes involving authentication, tokens, APNs, webhooks, or personal data.
5. Check findings against the code before fixing them. Document why you declined any suggestion. Run the actual build and tests. An AI review alone cannot establish that the change passes.
6. When the design changes, update the ADRs, OpenAPI document, runbooks, and issue dependencies together.
7. Describe the changes, commands and results, reviews, outstanding checks, and residual risks in the PR. Never claim that an unexecuted check passed.

## What to document where

- **Code** shows how the implementation works through structure, names, and behavior.
- **Tests** specify what behavior to expect and what the implementation guarantees.
- **Commit messages** explain why the change is needed and which problem it solves.
- **Code comments** explain why an alternative was rejected or which constraints must be preserved.

## Workarounds

Track workarounds for bugs or limitations in operating systems, libraries, or external services in an issue. Explain what the workaround avoids, how it works, and when it can be removed. Include the issue number in a code comment. Permanent design decisions and appropriate configuration do not count as workarounds.

## Security

- Never print secrets or leave them in code, configuration (including `wrangler.jsonc` and `.dev.vars`), documentation, URLs, GitHub Pages, logs, issues, PRs, test fixtures, or screenshots. Secrets include APNs `.p8` keys, X credentials, webhook signing secrets, relay credentials, session tokens, device tokens, D1 encryption keys, and Cloudflare API tokens.
- Keep X OAuth tokens, X API keys, DM and tweet text, and unnecessary X identifiers out of the operator's database.
- Obtain explicit owner approval before creating billable resources, deploying to production or preview, migrating production databases, expanding permissions or token scopes on GitHub, Cloudflare, or Apple, buying X API credits, or using the X API with a real account. Only perform actions that persist on X within the limits set by the relevant repository's `AGENTS.md`. In `tweetbox`, use only the @tacos_sin test account for those actions.
- Deploy through protected GitHub Environments with narrowly scoped Cloudflare credentials. Enable CodeQL and secret scanning where available. They are unavailable for private repositories on the Free plan.

## GitHub Actions

- Pin external actions and Docker images to full hashes. Add a version comment such as `# v1.2.3`. CI runs zizmor to check pinning, commits missing from upstream history, and mismatches between version comments and commits.
- Minimize `permissions` and set `persist-credentials: false` for `actions/checkout`.
- Never run untrusted PR code through `pull_request_target`. Pass external values such as `${{ github.event.* }}` through `env:` instead of interpolating them directly into `run:`. Do not use `secrets: inherit`.
- Reference reusable workflows by a commit SHA in the default branch's history.
- Pin tool versions and install them from verifiable sources such as `go install …@vX` or versioned PyPI releases.

## Working on GitHub

- Choose a branch prefix that reflects the change, such as `feature/`, `fix/`, `chore/`, or `docs/`. Open a PR against `main`. Never push directly to `main`. For a new repository, GitHub may initialize the first README.
- Squash merge PRs. The PR title and body become the commit on `main`, so keep the description current as the change evolves.
- Write documentation, issues, pull requests, and commit messages in English.
- Prefix issues derived from a design document with its ID, for example `[API-001] …`. Include acceptance criteria and dependencies in every issue and record dependencies in GitHub.
- Track issues in `zunda-pixel`'s personal GitHub Project 8. Do not create an organization project. Verify the project number and URL before making changes.
- Shared labels are `type:feature`, `type:security`, `type:docs`, `type:chore`, `bug`, `status:blocked`, `needs:owner`, `priority:p0`, and `priority:p1`. Items marked `needs:owner` require a decision or action by the owner. Do not proceed automatically. Follow local rules for repository-specific labels such as `workaround` in `tweetbox`.
- On the Free plan, private repositories cannot enforce rulesets, branch protection, or CODEOWNERS review requests. Follow the same process manually.

## Codex reviews on GitHub

- The organization's Codex integration reviews a PR when it opens, when it changes from draft to ready, or when someone comments `@codex review`. Pushing changes alone does not restart the review.
- Confirm that a review arrived. Check findings against the code and reply to each thread with the fix commit or the reason for declining the suggestion. After fixes, comment `@codex review` again and verify which commit was reviewed.
- If a usage limit, missing configuration, or execution failure prevents a review, record that in the PR. Do not report a clean review. Base the decision on an independent review in a separate context and actual build and test results.

## Files to copy into each repository

Once the organization makes `.github` public, GitHub can inherit community health files such as issue and PR templates, `CONTRIBUTING.md`, and `SECURITY.md`. Maintain local copies of the following files in each repository.

- `AGENTS.md` with these shared rules, the source commit, repository-specific rules, and verification commands.
- `.github/CODEOWNERS` and `.github/pull_request_template.md`.
- CI workflows in `.github/workflows/`, `zizmor.yml`, and `.github/dependabot.yml` with a cooldown.
- `LICENSE` using Apache License 2.0, as the owner selected for `tweetbox`.

When shared rules change, open follow-up PRs in the affected repositories and record the source commit in each copy.

---

## Repository guidelines for notification-service

This repository contains the operator's notification relay API. The relay is written in Swift in `apps/api/Sources` and compiled to WebAssembly ([ADR-0017](docs/adr/0017-swift-wasm.md)). TypeScript remains for what starts it (`apps/api/src/swift`), the maintenance entry point (`apps/api/src/d1-maintenance.ts`), the isolated fault tests (`apps/api/qa`), the operational scripts, the tests, and the D1 schema. It implements sections 3–5 and 7–9 of the design and tracks API-001, DB-001, AUTH-001, API-002, AUTH-002, API-003, APNS-002, and QA-001.

### Verification

Use the Node.js and pnpm versions pinned in `mise.toml`. Run `mise exec -- pnpm …` or activate mise in your shell.

```sh
pnpm install --frozen-lockfile
pnpm lint        # Biome (ADR-0001)
pnpm typecheck   # wrangler types --check and tsc with separate source and test configs
pnpm --filter @notification-service/api wasm      # Compile apps/api/Sources (Swift 6.4.4 with its Wasm SDK, Binaryen 134)
pnpm test        # Vitest on workerd (ADR-0002) against the compiled relay, and the script tests. Needs wasm first
pnpm build       # wrangler deploy --dry-run only. Needs wasm first
```

Git ignores the compiled programs. Compile again after every change in `apps/api/Sources` or `apps/api/Package.swift`, or the tests run the old program. In CI, `ci.yml` runs the static checks, and `swift.yml` compiles the programs and runs `pnpm test` and `pnpm build` with them.

### Rules

- Use dependencies released at least three days ago. Keep `minimumReleaseAge` in `pnpm-workspace.yaml` aligned with the Dependabot cooldown. Do not add `minimumReleaseAgeExclude` exceptions. Disable install scripts with `allowBuilds` set to false. If a package requires a script, explain why when enabling it.
- Keep local secrets in the untracked `apps/api/.dev.vars` file and list only names in `apps/api/.dev.vars.example`. Run `pnpm --filter @notification-service/api types` to generate `worker-configuration.d.ts` from the example. Regenerate after any change to `wrangler.jsonc` or `.dev.vars.example`. CI checks with `--check`.
- Dependabot groups Wrangler and `@cloudflare/*` in a single PR. Type version changes cause `typecheck` to fail. Run `types` on that branch and push the regenerated file. Keep `compatibility_date` within the range supported by the workerd version bundled with `@cloudflare/vitest-plugin` (ADR-0002).
- Update Node.js in `mise.toml` and in every workflow that sets it up (ADR-0003).
- `apps/api/openapi.json` is written by hand, and the app generates its client from it (IOS-002). Change it in the same PR as the relay. Give each endpoint an `operationId`, which becomes a Swift client method name. Declare `security` on endpoints requiring a session or relay credential. The tests check every response of the relay against it, and `test-swift/openapi.test.ts` checks that the relay accepts and refuses request bodies as its schemas say. A new keyword, pattern, or format needs support in `test-swift/support/contract.ts` and samples in that test. Return errors as problem+json through `Problem` in `Sources/RelayCore/Problem.swift` and generate `request_id` on the server. Omit error messages from responses and logs.
- Encrypt each APNs token and bind it to its device row with `DeviceToken` in `Sources/RelayCore/DeviceToken.swift`. Store it with a versioned HMAC fingerprint (ADR-0005). CHECK constraints validate the format. Verify keys against `DEVICE_TOKEN_KEY_CHECKS` from `scripts/key-check.mjs` before use. Rotate encryption keys in two stages, first adding the new key and then marking it current. Keep older keys until no ciphertext requires them. Do not rotate the fingerprint key. Never include tokens, keys, ciphertext, or fingerprints in logs or errors.
- Follow ADR-0006 for enrollment, sessions, challenges, device key signatures, and tokens, ADR-0007 for rotating and revoking relay credentials, ADR-0008 for device registration and proof of token possession, ADR-0009 for accepting and delivering relay events, and ADR-0010 for removing abandoned accounts. Follow ADR-0014 for App Attest verification and ADR-0015 for production enrollment and delivery controls. Sandbox enrollment requires `ENROLLMENT_INVITE_CODE`. Production enrollment requires App Attest and uses no invitation secret.
- Add a route in `Sources/RelayCore/App.swift`. A route for the app reads the session first, and a route for the user's Worker reads the relay credential first (ADR-0007), each before it reads the body. Only what they return says which account a request may touch.
- Apply `enforceRateLimit` (`Sources/RelayCore/RateLimit.swift`) with Workers Rate Limiting to anonymous endpoints and endpoints that write to D1. Define limits under `ratelimits` in `wrangler.jsonc`.
- Decode public keys, signatures, MACs, and other byte strings with `Base64URL` in `Sources/RelayCore/Encoding.swift`. Require canonical encoding, rejecting padding with `=` and noncanonical unused bits.
- Request headers appear in `observability` logs. Check that secrets in custom headers stay out of logs.
- Never run `wrangler deploy` without `--dry-run` until the owner approves deployment. Keep Cloudflare credentials and secrets outside this repository.
- Public responses such as `GET /health` must not expose versions, settings, or whether secrets are present.
- Define the D1 schema in `packages/db/src/schema.ts` and generate migrations with `pnpm --filter @notification-service/db generate` (drizzle-kit). Only edit generated SQL for migrations that rebuild a parent table. D1 ignores the generated `PRAGMA foreign_keys`. Remove all those statements, including the final ON, and place `PRAGMA defer_foreign_keys = on` first and `PRAGMA defer_foreign_keys = off` last. Turning deferral off alone can mask real violations, so `migrations.test.ts` must run `PRAGMA foreign_key_check` and check for orphaned rows. Avoid cascading foreign keys because a rebuild could delete child rows (ADR-0004). Verify that migrations preserve existing D1 data in `migrations.test.ts`. CI checks for schema drift. Obtain owner approval before migrating production D1.
- Store database times as integer Unix milliseconds (ADR-0004). Never compare them with text timestamps such as `CURRENT_TIMESTAMP` in raw SQL.
- The relay's SQL is in `Sources/RelayCore`. `packages/db` keeps the schema, the migrations, and the few queries of the isolated fault tests. Scope database reads and writes to the account and test that other accounts remain untouched. The only exceptions are lookup by credential hash to determine the account, APNs invalidation that also matches the token fingerprint, clearing other verifications of the same token when the verifying installation is active on its own account, and the scheduled cleanups in `Sources/RelayCore/Maintenance.swift`.
- D1 test data persists between tests in the same file. Generate distinct IDs, hashes, and tokens with `unique()` and avoid depending on other tests' rows.
- Put API tests in `apps/api/test/` and `apps/api/test-swift/`. These package-local directories implement section 7's `tests/{unit,…}` layout in this workspace. The tests reach the relay only as a client does, through requests, queue batches, and scheduled events, and read D1. They run the deployed program (`test-swift/support/entry.ts`), or `TestRelay`, the same code with pushes and App Attest roots that a test decides. Helpers with which a test acts as the app, such as issuing a challenge or signing with an installation key, are in `apps/api/test/helpers`. Use `node --test` for operational scripts that run on Node.js so verification uses the same runtime.
- The files in `apps/api/test-swift/__snapshots__` record what the TypeScript version of the relay answered before it was removed (ADR-0017). Never run `vitest -u` to make a test pass. Update a snapshot only for a change in behavior that the PR intends, and name that change in the PR.
- `apps/api/src/apns`, `src/devices`, `src/notifications`, `src/security`, and `packages/db/src/qa.ts` are what is left of the TypeScript relay. The isolated fault tests (`apps/api/qa`) run them, and until those run the Swift program they do not test what is deployed. Tests also use `src/security` and some of their types to act as the app. Nothing that is deployed may import them, and a change there does not change the relay.
- `apps/api/Sources` is Embedded Swift, which has no key paths, `Codable`, or casts to protocols. `Int` is 32 bits in Wasm. Use `Int64` for times and never convert an unchecked number from outside. A trap stops the whole isolate, not just the request. So does a JavaScript exception from a JavaScriptKit call without `.throws`, so check the arguments first.
- JavaScriptKit follows its `main` branch, and `Package.resolved` pins the commit, because no release supports this code in Embedded Swift yet. The owner asked for this, which takes precedence over the three-day rule. Review its diff before you update the pin.
- `apps/api/Package.swift` pins appattest-swift by revision, because it pins a fork of swift-asn1. To update it, change the revision, run `swift package resolve`, and check that no other pin moved and that swift-crypto is absent. Only `Sources/TestRelay` may import its testing interface (`@_spi(Testing)`), which can replace Apple's roots.
- The three-day rule does not apply to the owner's own packages, swift-cloudflare-workers and swift-webcrypto. The owner decided this on 2026-12-23. It still applies to what they depend on, except JavaScriptKit as described above.
