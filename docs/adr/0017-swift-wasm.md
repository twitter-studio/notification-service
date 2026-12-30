# ADR-0017: Move the relay to Swift, compiled to WebAssembly

Status: Proposed / 2026-12-23. The change that removes the TypeScript version completes the move. Merging it needs the owner's approval, because from then on every deployment deploys the Swift program.

## Context

The owner wants the relay in Swift, like Tweetbox and the user's Worker, on top of [swift-cloudflare-workers](https://github.com/swift-cloudflare/swift-cloudflare-workers) and [swift-webcrypto](https://github.com/zunda-pixel/swift-webcrypto). Every user's notifications pass through this relay, so a mistake here affects more people than one in the user's Worker.

## Decision

- The relay is the Swift program in `apps/api/Sources`. `wrangler.jsonc` names its entry point, `src/swift/index.ts`. It was moved one group of endpoints at a time next to the TypeScript version, and each step was checked by sending the same requests to both versions and comparing status, headers, body, logs, queries, and rows. The TypeScript version is removed. The maintenance entry point, the scripts, and the tests stay in TypeScript. The isolated fault tests (`apps/api/qa`) ran the TypeScript APNs gateway directly, so they are removed with it. Their results describe that gateway.
- Before the removal, the tests recorded what the TypeScript version answered to those requests, in `apps/api/test-swift/__snapshots__`, and the Swift version was required to answer the same in the same run. The tests now require the recorded answers. Unit tests of TypeScript modules were replaced by tests of the same behavior through the relay, written against both versions first. A snapshot is updated only for an intended change, never to make a test pass.
- Verify App Attest (ADR-0014) in Swift with [appattest-swift](https://github.com/zunda-pixel/appattest-swift) and Web Crypto. The Swift version first called the TypeScript verifier. On 2026-12-23 the owner asked to port App Attest first and allowed forking dependencies. appattest-swift pins a fork of swift-asn1, because no release of swift-asn1 compiles with Embedded Swift. The receipt keeps its `ar1` format.
- Only Apple's roots are trusted, and the library holds them. Naming others needs the testing interface of the library, which only `TestRelay` imports. The deployed program has no setting or flag for it. `test-swift/scripts/trust-anchors.test.mjs` checks this.
- Test pushes through a second program, `TestRelay`, that contains the same code and lets a test decide what happens to a push and which App Attest roots to trust. It is never deployed.
- The D1 schema, the format of queued jobs, stored ciphertext, and every signed message are those of the TypeScript version, so the move needed no migration.
- `openapi.json` is edited by hand. Every response in the tests must match the document, and bodies made from each limit in its schemas must be accepted or rejected as documented.
- Keep drizzle-kit for the schema and its migrations.
- Build with Embedded Swift. Do not commit the compiled program. The Swift workflow builds it from source and runs every test suite with that build. Two builds of one commit differ, so every deployment takes the program from the run that tested the commit on `main`, and needs that run and the CI run to have passed. This includes migrations and the maintenance entry point, which contain no Swift, because their tests run in the same workflow. [The deployment guide](../../ops/deployment.md) has the steps.
- Going back to an earlier program means reverting on `main`, because only the head of `main` can be deployed. The TypeScript version is in the history before its removal. It reads the same rows and queued jobs as long as no later change alters them.
- Start the program while the script loads, with a hash seed derived from the Worker's variables and secrets, because Workers forbids random values at that point.
- Then warm it up, still while the script loads, with made-up events and settings (`src/swift/warm.ts`): a relayed notification with its APNs request, a delayed retry, the settings, a session renewal, and the scheduled jobs. Otherwise the engine compiles these paths during the first event, which took more than the Free plan's 10 ms in the user's Worker. The warm-up replaces `fetch` and other globals, restores them, and never replaces `crypto.getRandomValues`. The renewal has a wrong App Attest signature, so it warms up the verification of assertions and stops before it needs a session token. Paths that need secret random values stay cold. So does the verification of attestations, because nobody else can make one that Apple's root signed. If an event takes another path, the relay starts anyway and logs `warm_up_failed` with its first event. A trap in Swift during the warm-up stops the script from loading, which fails the deployment.

## Differences from the TypeScript version

The TypeScript version is gone. This list stays as the record of what changed for clients and operators when the relay moved. `test-swift` asserts the Swift side of each difference that it could show.

- JSON nested deeper than 128 levels gets 400, because exhausting the Wasm stack would break the isolate. The TypeScript version ignores it in unknown fields.
- A JSON number of tens of thousands of digits gets 400. The TypeScript version ignores it in unknown fields.
- Control characters in a header count as spaces, because swift-http-types replaces them. In `Content-Type`, only spaces and tabs may precede a parameter, not other Unicode spaces.
- A display name or excerpt with the noncharacter U+FDD0 gets 422. The Swift version uses it to mark a lone surrogate, which a Swift string cannot hold.
- After APNs answered, the Swift version believes the status even if the body breaks off. The TypeScript version takes that for a transport error, so a 200 would send the notification again.
- Concurrent requests may each sign a JWT for APNs, but all send the first one that is ready. The TypeScript version shares the promise of one signature (ADR-0011).
- A failed scheduled job logs one more line, `Uncaught error in scheduled:` with the fixed name of the error.
- A fraction in the queue metrics is cut off. The TypeScript version reports such metrics as unavailable. Cloudflare counts whole messages and bytes.
- A key ID of `__proto__` in the key settings is an ordinary ID. The TypeScript version ignores it.

App Attest verification (ADR-0014) is stricter in these ways, and rejects with the same 401. `test-swift/app-attest.test.ts` covers the signature of an assertion, the intermediate certificate, and the first two looser ones. The others come from the source of the library, or from comparing changed proofs and certificates in both versions once.

- Certificates, signed attributes, the content of a receipt, and ECDSA signatures must be DER. The TypeScript version accepts BER and some wrong lengths and tags.
- A receipt must contain an intermediate certificate that did not issue itself. The TypeScript version also accepts a signer directly below the root.
- Every certificate must have version 3, an ECDSA key on P-256 or P-384, and a signature with SHA-256 or SHA-384. The algorithm outside the signed part must equal the one inside.
- Unknown critical extensions, name constraints, and policy constraints are rejected. The TypeScript version ignored each one that was tried. A critical extended key usage or certificate policy only has to be well formed.
- The path length of the root counts. CA certificates must have a key usage that allows signing certificates. The leaf must not be a CA, and its key usage, if present, must allow signatures.
- An object identifier with a component of more than 28 bits cannot be read, because `UInt` has 32 bits in Wasm. A certificate that needs one is rejected.
- Issuer names must match byte for byte. The TypeScript version ignores case.
- A receipt must not contain its signer twice, more than 4 certificates with the name of the issuer, more than 16 certificates in all, or revocation lists.
- CBOR may nest 16 levels and have 64 entries in a map. App Attest needs 3 levels and 5 entries.

It is looser in three ways. Neither lets anyone but the holder of Apple's keys make a valid proof.

- Other certificates in a receipt, such as a copy of the root, are ignored. The TypeScript version rejects a receipt if some of their fields are wrong.
- The signature of a receipt may use SHA-384 instead of SHA-256.
- If a receipt names its signer by subject key identifier, that must equal the extension of the certificate. The TypeScript version requires the SHA-1 hash of the public key.

If the encryption of a verified receipt fails, the Swift version answers 500. The TypeScript version answers 401, except for wrong keys in the settings.

The Swift version also logs the stage at which it rejected an attestation, as `app_attest_attestation_rejected` with one of the fixed names in the library. Few physical devices have tested the stricter checks, and the response does not say which one failed. The log contains nothing from the request.

## Known limits

- App Attest in Swift was verified on the sandbox with the attestation and an assertion of a development build on a physical iPhone, on 2026-12-23. That uses the development environment of App Attest. On the same day production deployed the Swift program, after the owner approved its Environment, and verified an assertion of a TestFlight build, which uses the production environment. Three notifications reached APNs and the device. No attestation of a TestFlight or App Store build has been verified in Swift yet. The first new enrollment will be the first.
- CodeQL analyses JavaScript and TypeScript, so it no longer reads the relay.
- CPU time on Cloudflare for the first request of an isolate after the warm-up. On the sandbox, the minute with that enrollment had a maximum of 11.2 ms, from 11 of its 14 requests.
- A trap in Swift breaks every later request in that isolate until Cloudflare replaces it. A JavaScript exception affects one request.
- D1 behavior on Cloudflare. Tests use the local D1.
- The isolated fault tests on Cloudflare existed only for the TypeScript gateway. The Swift program has not been run in one. Such a test would start the Swift program in its own Worker, D1, and queue, replace `fetch` for APNs with synthetic responses, and send events through `POST /v1/notifications`.

## Alternatives considered

- **Send some paths to Swift in production during the move.** Each step would then carry the risk of the switch, and both programs would load in every isolate.
- **Move everything in one change.** It would be too large to review.
