import { fileURLToPath } from "node:url";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import type { Plugin } from "vite";
import { defineConfig } from "vitest/config";

// Test in the Workers runtime (workerd) because Node.js could pass tests against APIs unavailable
// in production.
/** Runs the tests in `test/` against the Swift version by replacing two modules that they import. */
const swiftModules: Plugin = {
  name: "swift-modules",
  enforce: "pre",
  resolveId(source, importer) {
    if (!importer?.startsWith(fileURLToPath(new URL("./test/", import.meta.url)))) return;
    for (const [module, replacement] of [
      ["/src/app", "app.ts"],
      ["/src/apns/gateway", "gateway.ts"],
    ] as const)
      if (source.endsWith(module))
        return fileURLToPath(new URL(`./test-swift/support/${replacement}`, import.meta.url));
  },
};

// `vitest --mode swift` tests the Swift version instead of the entry point in wrangler.jsonc.
export default defineConfig(async ({ mode }) => {
  const isSwift = mode === "swift";
  const migrations = await readD1Migrations(
    fileURLToPath(new URL("../../packages/db/migrations", import.meta.url)),
  );
  const qaMigrations = await readD1Migrations(
    fileURLToPath(new URL("./qa/migrations", import.meta.url)),
  );
  return {
    plugins: [
      ...(isSwift ? [swiftModules] : []),
      cloudflareTest({
        ...(isSwift ? { main: "./test-swift/support/entry.ts" } : {}),
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          outboundService: (request) => {
            if (
              request.url === `https://api.sandbox.push.apple.com/3/device/${"ab".repeat(32)}` &&
              request.method === "POST"
            )
              return new Response(null, { status: 200 });
            throw new Error("Unexpected outbound request in test");
          },
          bindings: {
            TEST_MIGRATIONS: migrations,
            APP_ATTEST_POLICY: JSON.stringify({
              mode: "invite_only",
              appId: "TESTTEAM01.com.example.attest",
              environment: "development",
            }),
            QA_MIGRATIONS: qaMigrations,
            APNS_PROVIDER_KEYS: "",
            // Test keys only. Keep real keys in Cloudflare secrets (ADR-0005).
            DEVICE_TOKEN_KEYS: JSON.stringify({
              current: "test-1",
              keys: { "test-1": "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=" },
            }),
            DEVICE_TOKEN_FINGERPRINT_KEY: "QEFCQ0RFRkdISUpLTE1OT1BRUlNUVVZXWFlaW1xdXl8=",
            CHALLENGE_SIGNING_KEY: "YGFiY2RlZmdoaWprbG1ub3BxcnN0dXZ3eHl6e3x9fn8=",
            ENROLLMENT_INVITE_CODE: "test-invite-code-0123456789",
            DEVICE_TOKEN_KEY_CHECKS: JSON.stringify({
              fingerprint: "ded9776b92b0a8e2",
              keys: { "test-1": "8242446efc984a7c" },
            }),
          },
          // Dedicated test D1 database for applying migrations to existing data.
          d1Databases: { MIGRATION_DB: "migration-test", QA_DB: "qa-lab-test" },
        },
      }),
    ],
    test: {
      include: isSwift
        ? [
            "test-swift/**/*.test.ts",
            "test/health.test.ts",
            "test/enrollment.test.ts",
            "test/credentials.test.ts",
            "test/devices.test.ts",
            "test/notifications.test.ts",
            "test/apns-gateway.test.ts",
            "test/settings.test.ts",
            "test/app-attest-registration.test.ts",
          ]
        : ["test/**/*.test.ts"],
      setupFiles: ["./test/apply-migrations.ts"],
    },
  };
});
