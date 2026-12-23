# ADR-0017: Move the relay to Swift, compiled to WebAssembly

Status: Proposed / 2026-12-23

## Context

The owner wants the relay in Swift, like Tweetbox and the user's Worker, on top of [swift-cloudflare-workers](https://github.com/zunda-pixel/swift-cloudflare-workers) and [swift-webcrypto](https://github.com/zunda-pixel/swift-webcrypto). Every user's notifications pass through this relay, so a mistake here affects more people than one in the user's Worker.

## Decision

- Move one group of endpoints at a time into `apps/api/Sources`, next to the TypeScript version. `wrangler.jsonc` keeps deploying `src/index.ts` until everything has moved, so merging a step changes nothing in production. Switching the entry point needs the owner's approval.
- Check each step by sending the same requests to both versions and comparing status, headers, body, and logs. `test-swift/parity.test.ts` does this in workerd.
- Verify App Attest (ADR-0014) in Swift with [appattest-swift](https://github.com/zunda-pixel/appattest-swift) and Web Crypto. The Swift version first called the TypeScript verifier. On 2026-12-23 the owner asked to port App Attest first and allowed forking dependencies. appattest-swift pins a fork of swift-asn1, because no release of swift-asn1 compiles with Embedded Swift. The receipt keeps its `ar1` format, so both versions can use the same rows.
- Only Apple's roots are trusted, and the library holds them. Naming others needs the testing interface of the library, which only `TestRelay` imports. The deployed program has no setting or flag for it. `test-swift/scripts/trust-anchors.test.mjs` checks this.
- Test pushes through a second program, `TestRelay`, that contains the same code and lets a test decide what happens to a push and which App Attest roots to trust. It is never deployed.
- Keep the D1 schema, the format of queued jobs, stored ciphertext, and every signed message unchanged, so either version can run on the same data and a rollback stays possible.
- Check the Swift version against `openapi.json`, which the zod schemas still generate. Every response in its tests must match the document, and bodies made from each limit in the schemas must be accepted or rejected as documented. Once the zod schemas are gone, `openapi.json` is edited by hand and these tests keep it true.
- Keep drizzle-kit for the schema and its migrations.
- Build with Embedded Swift. Do not commit the compiled program. The Swift workflow builds it from source, separately from CI, because deployments wait for CI. Two builds of one commit differ, so the sandbox deploys the program from the run that tested it. The sandbox can deploy either version. Production deploys the Swift version only while the repository variable `PUBLIC_PRODUCTION_SWIFT_ENABLED` is `true`, under a confirmation that names the program. Only the owner sets it. [The deployment guide](../../ops/deployment.md#switch-production-to-the-swift-version) has the steps and the way back.
- Start the program while the script loads, with a hash seed derived from the Worker's variables and secrets, because Workers forbids random values at that point.
- Then warm it up, still while the script loads, with made-up events and settings (`src/swift/warm.ts`): a relayed notification with its APNs request, a delayed retry, the settings, a session renewal, and the scheduled jobs. Otherwise the engine compiles these paths during the first event, which took more than the Free plan's 10 ms in the user's Worker. The warm-up replaces `fetch` and other globals, restores them, and never replaces `crypto.getRandomValues`. The renewal has a wrong App Attest signature, so it warms up the verification of assertions and stops before it needs a session token. Paths that need secret random values stay cold. So does the verification of attestations, because nobody else can make one that Apple's root signed. If an event takes another path, the relay starts anyway and logs `warm_up_failed` with its first event. A trap in Swift during the warm-up stops the script from loading, which fails the deployment.

## Differences from the TypeScript version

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

## Open before the switch

- App Attest in Swift with a TestFlight or App Store build, which uses the production environment of App Attest. On 2026-12-23 the sandbox verified the attestation and an assertion of a development build on a physical iPhone, which uses the development environment.
- CPU time on Cloudflare for the first request of an isolate after the warm-up. On the sandbox, the minute with that enrollment had a maximum of 11.2 ms, from 11 of its 14 requests.
- A trap in Swift breaks every later request in that isolate until Cloudflare replaces it. A JavaScript exception affects one request.
- D1 behavior on Cloudflare. Tests use the local D1.

## Alternatives considered

- **Send some paths to Swift in production during the move.** Each step would then carry the risk of the switch, and both programs would load in every isolate.
- **Move everything in one change.** It would be too large to review.
