# AUTH-003 verification record

2026-11-04. [notification-service#15](https://github.com/twitter-studio/notification-service/issues/15) covers the design in [ADR-0014](../adr/0014-app-attest.md). This record covers [service PR #42](https://github.com/twitter-studio/notification-service/pull/42) and [Tweetbot PR #396](https://github.com/twitter-studio/tweetbox/pull/396).

## Automated checks and review

- The API passed lint, type checking, 330 workerd tests, 14 probe tests, 9 Node operations script tests and a dry-run build.
- D1 regeneration showed no differences in either the normal or QA Drizzle configuration. Tests covered first enrollment, promotion from pending, concurrent counter updates, account deletion races, key replacement and recovery from a disconnect before sending.
- The iOS build used XcodeMCPKit. All 715 tests passed with no failures, skipped tests or warnings in the final build. Tests covered persistence and restart, transient failures, expiration, invalidKey and recovery from 428. We also checked enrollment screens in Japanese and English.
- We worked around a Simulator crash in the DeviceCheck support check by skipping the API on unsupported environments ([Tweetbot #397](https://github.com/twitter-studio/tweetbox/issues/397)). The physical-device support check remains in place.
- We addressed findings from independent code and security reviews. The final changes to flags, nonce and diagnostic logs had no findings. GitHub Codex found no issues on re-review of iOS 814b8ae. The latest service changes still need a re-review request on the PR.

## Approved scope and deployment

The owner approved Apple capability and automatic signing updates, a migration on the existing sandbox D1, the Worker update and physical-device tests while keeping invitations mandatory. The CLI deployment received a one-time exception to the GitHub Environment rule.

- We successfully applied the generated `0001_low_whirlwind.sql` to the existing `notification-service` D1 database. We confirmed the new table and zero foreign key violations.
- Worker version `d195a5ce-c379-4a1d-be27-1dd209e9fbce` retained the existing queue, Cron and 5 secrets. We created no resources or secrets.
- Health returned 200. Unauthenticated `GET /v1/settings` returned 401 and no-store. `APP_ATTEST_POLICY` retained `invite_only`, development and bundle version `1`.

## Automatic signing and physical device

The Xcode 27.3 GUI recognized the Apple Account and Team, but headless builds returned `No Accounts` and the alternative official MCP returned `Transport closed`. The owner successfully built for the device through the normal UI with Automatically manage signing enabled. Headless XcodeMCPKit builds succeeded afterward. We kept automatic signing throughout. We recorded the observations and recovery steps in [Tweetbot #398](https://github.com/twitter-studio/tweetbox/issues/398) without attributing the cause specifically to XcodeMCPKit.

The signed App Attest entitlement was `development` and the application identifier was `PU5HXZ4FZ2.com.twitter-studio.Tweetbot`. We confirmed the automatic iOS Team Provisioning Profile and CFBundleVersion `1` and installed and launched the latest iOS source, 814b8ae, on an iPhone 16 running iOS 27.3.

- Initial attestation promoted an existing pending enrollment to `verified` and created one App Attest row with counter `0`. Apple's certificate chain, nonce, key, receipt signature and purpose, App ID, version and distribution category all passed verification.
- After expiring the same installation's session, an assertion from the device obtained one new active session. The counter advanced from `0 → 6`. Failed attempts also increment the device counter, so values need not be consecutive. The app showed notifications as “On.” We kept the account, relay credential and App Attest key intact.
- Aggregate checks confirmed receipt storage as `ar1` ciphertext. We neither printed nor recorded values, certificates, signatures, key IDs, public keys or tokens.

## Compatibility fixes from device testing

The real assertion flags were `0xc0` and the extensions started at offset 37. The RP ID, version and distribution category matched. We parse the structure by purpose and reject unsupported flags. Extension validation remains mandatory.

Following Apple's procedure, we pass the `SHA256(authenticatorData || SHA256(clientData))` nonce to ECDSA-SHA256 for signature verification. Passing concatenated data directly failed on the device. We corrected it and added a regression test rejecting the previous format. We also cross-checked [signature verification in appattest-swift df0d85a](https://github.com/zunda-pixel/appattest-swift/blob/df0d85a46f091c4b0affb6d1ee1e9b4cfc75ad1e/Sources/AppAttest/VerifyAssertion.swift) and its [assertion structure](https://github.com/zunda-pixel/appattest-swift/blob/df0d85a46f091c4b0affb6d1ee1e9b4cfc75ad1e/Sources/AppAttest/Assertion.swift). Device signature verification and counter updates succeeded with the final configuration.

We removed diagnostic flag and match logs. The final code logs only fixed rejection stages. Canary checks confirmed that inputs and exceptions stayed out of logs.

## Out of scope

This work excluded production deployment, key issuance, mandatory App Attest enforcement, removing invitations, X connectivity, fraud metric retrieval, DeviceCheck secret issuance, plan changes and new paid resources. The code and rejection tests for switching to `required` are ready. The actual switch requires separate owner approval.
