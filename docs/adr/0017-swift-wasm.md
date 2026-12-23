# ADR-0017: Move the relay to Swift, compiled to WebAssembly

Status: Proposed / 2026-12-23

## Context

The owner wants the relay in Swift, like Tweetbox and the user's Worker, on top of [swift-cloudflare-workers](https://github.com/zunda-pixel/swift-cloudflare-workers) and [swift-webcrypto](https://github.com/zunda-pixel/swift-webcrypto). Every user's notifications pass through this relay, so a mistake here affects more people than one in the user's Worker.

## Decision

- Move one group of endpoints at a time into `apps/api/Sources`, next to the TypeScript version. `wrangler.jsonc` keeps deploying `src/index.ts` until everything has moved, so merging a step changes nothing in production. Switching the entry point needs the owner's approval.
- Check each step by sending the same requests to both versions and comparing status, headers, body, and logs. `test-swift/parity.test.ts` does this in workerd.
- Keep App Attest verification (ADR-0014) in TypeScript and call it from Swift. `src/swift/relay.ts` offers it like a service binding, which only the Swift program can reach. It covers `registrationProof`, so the encryption of the receipt stays there too. The owner decided this on 2026-12-22. Moving it needs certificate and CMS verification in Swift and a security review of its own.
- Test pushes through a second program, `TestRelay`, that contains the same code and lets a test decide what happens to a push. It is never deployed.
- Keep the D1 schema, the format of queued jobs, stored ciphertext, and every signed message unchanged, so either version can run on the same data and a rollback stays possible.
- Check the Swift version against `openapi.json`, which the zod schemas still generate. Every response in its tests must match the document, and bodies made from each limit in the schemas must be accepted or rejected as documented. Once the zod schemas are gone, `openapi.json` is edited by hand and these tests keep it true.
- Keep drizzle-kit for the schema and its migrations.
- Build with Embedded Swift. Do not commit the compiled program. The Swift workflow builds it from source, separately from CI, because deployments wait for CI. Two builds of one commit differ, so the sandbox deploys the program from the run that tested it. The sandbox can deploy either version. Production cannot deploy the Swift version until the switch is approved.
- Start the program while the script loads, with a hash seed derived from the Worker's variables and secrets, because Workers forbids random values at that point.
- Then warm it up, still while the script loads, with made-up events and settings (`src/swift/warm.ts`): a relayed notification with its APNs request, a delayed retry, the settings, and the scheduled jobs. Otherwise the engine compiles these paths during the first event, which took more than the Free plan's 10 ms in the user's Worker. The warm-up replaces `fetch` and other globals, restores them, and never replaces `crypto.getRandomValues`. Paths that need secret random values or App Attest, such as enrollment, stay cold. If an event takes another path, the relay starts anyway and logs `warm_up_failed` with its first event. A trap in Swift during the warm-up stops the script from loading, which fails the deployment.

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

## Open before the switch

- CPU time on Cloudflare, including the first request of an isolate after the warm-up.
- A trap in Swift breaks every later request in that isolate until Cloudflare replaces it. A JavaScript exception affects one request.
- D1 behavior on Cloudflare. Tests use the local D1.

## Alternatives considered

- **Send some paths to Swift in production during the move.** Each step would then carry the risk of the switch, and both programs would load in every isolate.
- **Move everything in one change.** It would be too large to review.
