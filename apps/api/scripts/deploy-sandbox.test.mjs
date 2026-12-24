import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { checkSnapshot, deploymentConfig, executeDeployment } from "./deploy-sandbox.mjs";
import { DeploymentFailure } from "./deployment-gate.mjs";

const sha = "a".repeat(40),
  version = "11111111-1111-4111-8111-111111111111";
const env = {
  GITHUB_ACTIONS: "true",
  GITHUB_RUN_ATTEMPT: "1",
  GITHUB_RUN_ID: "123",
  GITHUB_EVENT_NAME: "workflow_dispatch",
  GITHUB_REF: "refs/heads/main",
  SANDBOX_DEPLOY_ENABLED: "true",
  GITHUB_SHA: sha,
  DEPLOY_SHA: sha,
  GITHUB_REPOSITORY: "synthetic/repo",
  DEPLOY_REVIEWER: "owner",
  DEPLOY_OPERATION: "deploy",
  DEPLOY_CONFIRMATION: `deploy:${sha}`,
  MAINTENANCE_CONFIRMED: "true",
  SCHEMA_CONFIRMED: "true",
  GH_TOKEN: "synthetic-github-secret",
  // The ID of the swift.yml run that the gate job found and that the program was downloaded from.
  SWIFT_RUN: "42",
  CLOUDFLARE_API_TOKEN: "synthetic-cloudflare-secret",
  CLOUDFLARE_ACCOUNT_ID: "a".repeat(32),
  CF_WORKER_SUBDOMAIN: "synthetic",
  CF_QUEUE_ID: "b".repeat(32),
  WORKER_NAME: "notification-service",
  D1_DATABASE_ID: "22222222-2222-4222-8222-222222222222",
};
const publicEnv = {
  ...env,
  SANDBOX_DEPLOY_ENABLED: "false",
  PUBLIC_PRODUCTION_DEPLOY_ENABLED: "true",
  WORKER_NAME: "notification-service-production",
  VERIFICATION_DEVICE_TOKEN_KEY_CHECKS: JSON.stringify({
    fingerprint: "0123456789abcdef",
    keys: { "prod-verification": "fedcba9876543210" },
  }),
  PROD_DEVICE_TOKEN_KEY_CHECKS: JSON.stringify({
    fingerprint: "1111222233334444",
    keys: { production: "5555666677778888" },
  }),
};
const oldTopic = "com.twitter-studio.Tweetbot";
const newTopic = "com.twitter-studio.Tweetbox";

function fixture({
  mutate = () => {},
  inspectWritten = () => {},
  versionID = version,
  dirty = false,
  migrate = false,
  publicProduction = false,
  bootstrap = false,
  enrollmentResponse,
  mode,
} = {}) {
  const targetEnv = publicProduction
    ? {
        ...publicEnv,
        ...(mode && mode !== "closed"
          ? { PUBLIC_DEPLOY_MODE: mode, DEPLOY_CONFIRMATION: `deploy-${mode}:${sha}` }
          : {}),
      }
    : env;
  if (mode === "maintenance") {
    targetEnv.SCHEMA_CONFIRMED = "false";
    targetEnv.BACKUP_CONFIRMED = "true";
  }
  const target = publicProduction ? "production" : "sandbox";
  const environment = migrate ? `${target}-migrations` : target;
  const selectedEnv = migrate
    ? {
        ...targetEnv,
        DEPLOY_OPERATION: "migrate",
        DEPLOY_CONFIRMATION: `migrate:${sha}`,
        BACKUP_CONFIRMED: "true",
        ...(publicProduction ? { PUBLIC_WORKER_READ_TOKEN: "synthetic-read-only" } : {}),
        SCHEMA_CONFIRMED: "false",
      }
    : targetEnv;
  const { config } = deploymentConfig(selectedEnv, { publicProduction });
  const secrets = [
    "APNS_PROVIDER_KEYS",
    "CHALLENGE_SIGNING_KEY",
    "DEVICE_TOKEN_FINGERPRINT_KEY",
    "DEVICE_TOKEN_KEYS",
    ...(publicProduction ? [] : ["ENROLLMENT_INVITE_CODE"]),
  ];
  const snapshot = {
    bindings: [
      ...Object.entries(config.vars).map(([name, text]) => ({ name, text, type: "plain_text" })),
      ...secrets.map((name) => ({ name, type: "secret_text" })),
      { name: "DB", type: "d1", id: env.D1_DATABASE_ID },
      {
        name: config.queues.producers[0].binding,
        type: "queue",
        queue_name: config.queues.producers[0].queue,
      },
    ],
  };
  const calls = [];
  let mutations = 0;
  return {
    snapshot,
    env: selectedEnv,
    publicProduction,
    calls,
    count: () => mutations,
    fetchImpl: async (url, options) => {
      calls.push(url);
      const u = new URL(url);
      assert.equal(options.redirect, "error");
      if (u.hostname === "api.github.com") {
        assert.equal(options.headers.Authorization, "Bearer synthetic-github-secret");
        if (u.pathname.endsWith("/approvals"))
          return Response.json([
            {
              state: "approved",
              user: { login: "owner" },
              environments: [{ name: environment }],
            },
          ]);
        if (u.pathname.endsWith(`/${environment}`))
          return Response.json({
            name: environment,
            can_admins_bypass: false,
            protection_rules: [
              {
                type: "required_reviewers",
                reviewers: [{ type: "User", reviewer: { login: "owner" } }],
              },
            ],
            deployment_branch_policy: { custom_branch_policies: true, protected_branches: false },
          });
        if (u.pathname.endsWith("deployment-branch-policies"))
          return Response.json({
            total_count: 1,
            branch_policies: [{ name: "main", type: "branch" }],
          });
        return Response.json({
          workflow_runs: [
            {
              id: 42,
              head_sha: sha,
              event: "push",
              head_branch: "main",
              status: "completed",
              conclusion: "success",
            },
          ],
        });
      }
      if (u.hostname === "api.cloudflare.com") {
        const stateRead = publicProduction && migrate && !u.pathname.includes("/d1/database/");
        assert.equal(
          options.headers.Authorization,
          stateRead ? "Bearer synthetic-read-only" : "Bearer synthetic-cloudflare-secret",
        );
        assert.equal(options.method, undefined);
        let result;
        if (u.pathname.includes("/d1/database/"))
          result = { uuid: env.D1_DATABASE_ID, name: config.d1_databases[0].database_name };
        else if (u.pathname.endsWith("/settings") || u.pathname.includes("/versions/")) {
          result = structuredClone(snapshot);
          if (mode === "maintenance" && mutations === 0)
            result.bindings = result.bindings.filter(
              ({ name }) => name !== "PUBLIC_D1_MAINTENANCE_SHA",
            );
          if (bootstrap && mutations === 0) {
            result.bindings = result.bindings.filter((binding) => binding.type === "secret_text");
            result.bindings.push({
              name: "PUBLIC_PRODUCTION_BOOTSTRAP",
              type: "plain_text",
              text: "true",
            });
          }
        } else if (u.pathname.endsWith("/metrics")) result = { backlog_count: 0, backlog_bytes: 0 };
        else if (u.pathname.endsWith("/deployments"))
          result = { deployments: [{ versions: [{ version_id: versionID, percentage: 100 }] }] };
        else if (u.pathname.endsWith("/schedules"))
          result = { schedules: config.triggers.crons.map((cron) => ({ cron })) };
        else if (u.pathname.endsWith(`/workers/workers/${config.name}`))
          result = {
            name: config.name,
            subdomain: {
              url: `https://${config.name}.${targetEnv.CF_WORKER_SUBDOMAIN}.workers.dev`,
            },
          };
        else if (u.pathname.endsWith("/workers/subdomain"))
          return new Response(null, { status: 403 });
        else {
          const empty = bootstrap && mutations === 0;
          result = {
            queue_id: targetEnv.CF_QUEUE_ID,
            queue_name: config.queues.producers[0].queue,
            producers_total_count: empty ? 0 : 1,
            consumers_total_count: empty ? 0 : 1,
            producers: empty ? [] : [{ type: "worker", script: config.name }],
            consumers: empty ? [] : [{ type: "worker", script: config.name }],
          };
        }
        mutate(u, result);
        if (u.pathname.includes("/versions/"))
          result = { id: u.pathname.split("/").at(-1), resources: result };
        return Response.json({ success: true, result });
      }
      assert.equal(options.headers?.Authorization, undefined);
      if (publicProduction && u.pathname === "/v1/enrollments") {
        assert.equal(options.method, "POST");
        assert.equal(options.headers["Content-Type"], "application/json");
        assert.deepEqual(JSON.parse(options.body), {
          challenge: "",
          public_key: "",
          signature: "",
        });
        if (enrollmentResponse) return enrollmentResponse();
        return enrollmentProblem(mode === "open" ? 401 : 403);
      }
      assert.equal(options.headers, undefined);
      assert.equal(u.origin, `https://${targetEnv.WORKER_NAME}.synthetic.workers.dev`);
      assert.equal(u.pathname, "/health");
      assert.equal(options.method, "GET");
      return new Response(null, { status: 200 });
    },
    runCommand: (command, args, options) => {
      if (command === "git")
        return { status: 0, stdout: args[0] === "rev-parse" ? sha : dirty ? "modified" : "" };
      assert.equal(command, "pnpm");
      mutations++;
      const written = JSON.parse(readFileSync(args.at(-1), "utf8"));
      inspectWritten(written);
      assert.equal(written.preview_urls, false);
      if (publicProduction) assert.deepEqual(written.vars, config.vars);
      assert.equal(written.name, targetEnv.WORKER_NAME);
      assert.equal(written.d1_databases[0].database_name, config.d1_databases[0].database_name);
      assert.equal(JSON.stringify(written).includes("secret"), false);
      assert.equal(options.env.CLOUDFLARE_ACCOUNT_ID, env.CLOUDFLARE_ACCOUNT_ID);
      assert.equal(options.env.GH_TOKEN, undefined);
      assert.equal(options.env.PUBLIC_WORKER_READ_TOKEN, undefined);
      if (migrate) assert.ok(args.includes("migrations") && args.includes("--remote"));
      return { status: 0, stdout: `Current Version ID: ${version}\nprivate value never printed` };
    },
  };
}
test("updates the paused sandbox and verifies the live version, settings, queue, cron, and health endpoint", async () => {
  const f = fixture();
  const result = await executeDeployment(env, f);
  assert.equal(f.count(), 1);
  assert.equal(result.status, "sandbox_deployed");
  assert.equal(result.version, version);
  assert.deepEqual(Object.keys(result).sort(), ["sha", "status", "version"]);
  assert.equal(JSON.stringify(result).includes("secret"), false);
});
// Every operation that the two deployment workflows can run.
const operations = [
  ["a sandbox deployment", {}, "sandbox_deployed"],
  ["a sandbox migration", { migrate: true }, "migration_applied"],
  ...["closed", "open", "stop", "maintenance"].map((mode) => [
    `a production deployment in ${mode} mode`,
    { publicProduction: true, mode },
    `public_production_${mode}_deployed`,
  ]),
  ["a production migration", { publicProduction: true, migrate: true }, "migration_applied"],
];
for (const [name, options, status] of operations) {
  test(`runs ${name} only with the Swift run that the gate found again after approval`, async () => {
    for (const SWIFT_RUN of ["41", "", undefined, "042", "42 ", "4"]) {
      const other = fixture(options);
      await assert.rejects(
        executeDeployment({ ...other.env, SWIFT_RUN }, other),
        DeploymentFailure,
      );
      assert.equal(other.count(), 0);
      // It stops after the gate, before reading or changing anything at Cloudflare.
      assert.ok(other.calls.length > 0);
      assert.ok(other.calls.every((url) => url.startsWith("https://api.github.com/")));
    }
    const f = fixture(options);
    assert.equal(f.env.SWIFT_RUN, "42");
    const result = await executeDeployment(f.env, f);
    assert.equal(result.status, status);
    assert.equal(Object.hasOwn(result, "program"), false);
    assert.equal(f.count(), 1);
    assert.deepEqual(
      f.calls.filter((url) => url.includes("/actions/workflows/")).map((url) => url.split("?")[0]),
      ["ci.yml", "swift.yml"].map(
        (workflow) =>
          `https://api.github.com/repos/synthetic/repo/actions/workflows/${workflow}/runs`,
      ),
    );
  });
  test(`rejects the confirmation of the removed program choice for ${name} before making any requests`, async () => {
    const f = fixture(options);
    const [operation, sha] = f.env.DEPLOY_CONFIRMATION.split(":");
    const [first, ...rest] = operation.split("-");
    for (const leftover of [
      {},
      { DEPLOY_PROGRAM: "swift", PUBLIC_PRODUCTION_SWIFT_ENABLED: "true" },
    ])
      for (const confirmation of [
        [first, "swift", ...rest],
        [first, ...rest, "swift"],
      ]) {
        const DEPLOY_CONFIRMATION = `${confirmation.join("-")}:${sha}`;
        await assert.rejects(
          executeDeployment({ ...f.env, ...leftover, DEPLOY_CONFIRMATION }, f),
          DeploymentFailure,
        );
      }
    assert.equal(f.calls.length, 0);
    assert.equal(f.count(), 0);
  });
}
test("deploys the Swift entry point everywhere except for maintenance, whatever a leftover program choice says", async () => {
  for (const [, options] of operations) {
    const expected = options.mode === "maintenance" ? "d1-maintenance.ts" : "swift/index.ts";
    const { config } = deploymentConfig(fixture(options).env, options);
    assert.equal(config.main, fileURLToPath(new URL(`../src/${expected}`, import.meta.url)));
    for (const leftover of [
      { DEPLOY_PROGRAM: "typescript" },
      { DEPLOY_PROGRAM: "swift", PUBLIC_PRODUCTION_SWIFT_ENABLED: "true" },
      { DEPLOY_PROGRAM: "other", PUBLIC_PRODUCTION_SWIFT_ENABLED: "false" },
    ]) {
      const written = [];
      const f = fixture({ ...options, inspectWritten: (value) => written.push(value) });
      const env = { ...f.env, ...leftover };
      assert.deepEqual(deploymentConfig(env, options).config, config);
      await executeDeployment(env, f);
      assert.deepEqual(written, [config]);
    }
  }
});
for (const [name, options] of [
  [
    "a queue backlog",
    {
      mutate: (url, data) => {
        if (url.pathname.endsWith("/metrics")) data.backlog_count = 1;
      },
    },
  ],
  [
    "the wrong queue",
    {
      mutate: (_url, data) => {
        if ("queue_name" in data) data.queue_name = "other";
      },
    },
  ],
  [
    "a missing secret",
    {
      mutate: (_url, data) => {
        if (data.bindings)
          data.bindings = data.bindings.filter((value) => value.type !== "secret_text");
      },
    },
  ],
  [
    "mismatched settings",
    {
      mutate: (_url, data) => {
        if (data.bindings)
          data.bindings.find((value) => value.type === "plain_text").text = "other";
      },
    },
  ],
  ["uncommitted changes", { dirty: true }],
])
  test(`blocks deployment with ${name}`, async () => {
    const f = fixture(options);
    await assert.rejects(executeDeployment(env, f));
    assert.equal(f.count(), 0);
  });
test("fails if the live version differs even after deployment succeeds", async () => {
  const f = fixture({ versionID: "33333333-3333-4333-8333-333333333333" });
  await assert.rejects(executeDeployment(env, f));
  assert.equal(f.count(), 1);
});
for (const [key, value] of Object.entries({
  CLOUDFLARE_ACCOUNT_ID: "../other",
  CF_WORKER_SUBDOMAIN: "other.invalid/path",
  CF_QUEUE_ID: "bad",
  WORKER_NAME: "bad/name",
}))
  test(`keeps invalid ${key} values out of the configuration`, () => {
    assert.throws(() => deploymentConfig({ ...env, [key]: value }));
  });

test("checks a separate environment for migrations and runs only D1 operations", async () => {
  const f = fixture({ migrate: true });
  const result = await executeDeployment(f.env, f);
  assert.equal(result.status, "migration_applied");
  assert.equal(f.count(), 1);
  assert.equal(
    f.calls.filter((url) => new URL(url).origin === "https://api.cloudflare.com").length,
    1,
  );
});

test("allows safe KCV additions before deployment and requires an exact match afterward", () => {
  const f = fixture();
  const { config } = deploymentConfig(env);
  const next = structuredClone(config);
  const checks = JSON.parse(next.vars.DEVICE_TOKEN_KEY_CHECKS);
  checks.keys["synthetic-new-key"] = "1111111111111111";
  next.vars.DEVICE_TOKEN_KEY_CHECKS = JSON.stringify(checks);
  assert.doesNotThrow(() => checkSnapshot(f.snapshot, next, { before: true }));
  assert.throws(() => checkSnapshot(f.snapshot, next));
});
for (const [name, change] of [
  [
    "a fingerprint key KCV change",
    (checks) => {
      checks.fingerprint = "ffffffffffffffff";
    },
  ],
  [
    "a previous encryption key KCV change",
    (checks) => {
      checks.keys[Object.keys(checks.keys)[0]] = "ffffffffffffffff";
    },
  ],
  [
    "removal of a previous encryption key",
    (checks) => {
      delete checks.keys[Object.keys(checks.keys)[0]];
    },
  ],
])
  test(`blocks ${name} during routine deployment`, () => {
    const f = fixture();
    const { config } = deploymentConfig(env);
    const checks = JSON.parse(config.vars.DEVICE_TOKEN_KEY_CHECKS);
    change(checks);
    config.vars.DEVICE_TOKEN_KEY_CHECKS = JSON.stringify(checks);
    assert.throws(() => checkSnapshot(f.snapshot, config, { before: true }));
  });
for (const [name, change] of [
  [
    "an App ID change",
    (policy) => {
      policy.appId = "other.example";
    },
  ],
  [
    "a switch to production",
    (policy) => {
      policy.environment = "production";
    },
  ],
  [
    "a switch to required",
    (policy) => {
      policy.mode = "required";
    },
  ],
])
  test(`blocks ${name} during routine deployment`, () => {
    const f = fixture();
    const { config } = deploymentConfig(env);
    const policy = JSON.parse(config.vars.APP_ATTEST_POLICY);
    change(policy);
    config.vars.APP_ATTEST_POLICY = JSON.stringify(policy);
    assert.throws(() => checkSnapshot(f.snapshot, config, { before: true }));
  });

for (const id of ["bad key", "k".repeat(33)])
  test(`rejects invalid encryption key ID ${id}`, () => {
    const f = fixture();
    const { config } = deploymentConfig(env);
    const checks = JSON.parse(config.vars.DEVICE_TOKEN_KEY_CHECKS);
    checks.keys[id] = "1111111111111111";
    config.vars.DEVICE_TOKEN_KEY_CHECKS = JSON.stringify(checks);
    assert.throws(() => checkSnapshot(f.snapshot, config, { before: true }));
  });
test("uses dedicated resources and closes enrollment and delivery on the first public production deployment", async () => {
  const f = fixture({ publicProduction: true, bootstrap: true });
  const { config } = deploymentConfig(
    {
      ...f.env,
      PUBLIC_ENROLLMENT_ENABLED: "true",
      PUBLIC_DELIVERY_ENABLED: "true",
    },
    f,
  );
  assert.equal(config.vars.PUBLIC_ENROLLMENT_ENABLED, "false");
  assert.equal(config.vars.PUBLIC_DELIVERY_ENABLED, "false");
  assert.equal(config.d1_databases[0].database_name, "notification-service-production");
  assert.equal(config.queues.producers[0].queue, "notification-apns-production");
  assert.deepEqual(
    config.ratelimits.map((limit) => limit.namespace_id),
    ["1205", "1201", "1202", "1203", "1204"],
  );
  assert.deepEqual(JSON.parse(config.vars.APP_ATTEST_POLICY), {
    appId: "PU5HXZ4FZ2.com.twitter-studio.Tweetbox",
    environment: "production",
    mode: "required",
  });
  assert.equal((await executeDeployment(f.env, f)).status, "public_production_closed_deployed");
  assert.ok(f.calls.some((url) => url.endsWith("/environments/production")));
  assert.ok(f.calls.every((url) => !url.includes("prod-verification")));
});

test("rejects sandbox Workers, D1 databases, key check values, and approvals for public production", async () => {
  const f = fixture({ publicProduction: true, bootstrap: true });
  const sandboxChecks = JSON.parse(deploymentConfig(env).config.vars.DEVICE_TOKEN_KEY_CHECKS);
  const sandboxDatabase = /"database_id":\s*"([a-f0-9-]{36})"/.exec(
    readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8"),
  )?.[1];
  assert.ok(sandboxDatabase);
  for (const overrides of [
    { WORKER_NAME: env.WORKER_NAME },
    { D1_DATABASE_ID: sandboxDatabase },
    {
      PROD_DEVICE_TOKEN_KEY_CHECKS: JSON.stringify({
        fingerprint: sandboxChecks.fingerprint,
        keys: { production: "5555666677778888" },
      }),
    },
    {
      PROD_DEVICE_TOKEN_KEY_CHECKS: JSON.stringify({
        fingerprint: "1111222233334444",
        keys: { production: Object.values(sandboxChecks.keys)[0] },
      }),
    },
  ])
    assert.throws(() => deploymentConfig({ ...f.env, ...overrides }, f));
  assert.equal((await executeDeployment(f.env, f)).status, "public_production_closed_deployed");
  assert.ok(f.calls.every((url) => !url.includes("/environments/sandbox")));
});

test("makes no production changes with an invalid environment or a verification Worker", async () => {
  const f = fixture({ publicProduction: true });
  await assert.rejects(
    executeDeployment(
      {
        ...f.env,
        PUBLIC_PRODUCTION_DEPLOY_ENABLED: "false",
        SANDBOX_DEPLOY_ENABLED: "true",
      },
      f,
    ),
  );
  assert.equal(f.calls.length, 0);
  assert.throws(() =>
    deploymentConfig({ ...f.env, WORKER_NAME: "notification-service-prod-verification" }, f),
  );
  assert.throws(() =>
    deploymentConfig(
      {
        ...f.env,
        PROD_DEVICE_TOKEN_KEY_CHECKS: JSON.stringify({
          fingerprint: "0123456789abcdef",
          keys: { production: "5555666677778888" },
        }),
      },
      f,
    ),
  );
  assert.equal(f.count(), 0);
});

test("blocks production deployment if the retired verification KCV is missing or matches a production key", async () => {
  const f = fixture({ publicProduction: true });
  const retired = JSON.parse(publicEnv.VERIFICATION_DEVICE_TOKEN_KEY_CHECKS);
  const retiredKey = retired.keys["prod-verification"];
  const production = (fingerprint, key) =>
    JSON.stringify({ fingerprint, keys: { production: key } });
  for (const [overrides, error] of [
    [{ VERIFICATION_DEVICE_TOKEN_KEY_CHECKS: undefined }],
    [{ VERIFICATION_DEVICE_TOKEN_KEY_CHECKS: "" }],
    [{ VERIFICATION_DEVICE_TOKEN_KEY_CHECKS: JSON.stringify({ ...retired, keys: {} }) }],
    [
      {
        VERIFICATION_DEVICE_TOKEN_KEY_CHECKS: JSON.stringify({
          ...retired,
          keys: { production: retiredKey },
        }),
      },
    ],
    [
      { PROD_DEVICE_TOKEN_KEY_CHECKS: production("1111222233334444", retiredKey) },
      DeploymentFailure,
    ],
    [
      { PROD_DEVICE_TOKEN_KEY_CHECKS: production("1111222233334444", retired.fingerprint) },
      DeploymentFailure,
    ],
    [
      { PROD_DEVICE_TOKEN_KEY_CHECKS: production(retiredKey, "5555666677778888") },
      DeploymentFailure,
    ],
  ]) {
    const env = { ...f.env, ...overrides };
    if (error) assert.throws(() => deploymentConfig(env, f), error);
    else assert.throws(() => deploymentConfig(env, f));
    await assert.rejects(executeDeployment(env, f));
  }
  assert.equal(f.count(), 0);
});

for (const mode of ["sandbox", "closed", "open", "stop"]) {
  const publicProduction = mode !== "sandbox";
  test(`rejects the retired topic and App ID even when both ${mode} snapshots agree`, async () => {
    const f = fixture({
      publicProduction,
      mode,
      mutate(_url, result) {
        if (!result.bindings) return;
        result.bindings.find(({ name }) => name === "APNS_TOPICS").text = oldTopic;
        const policy = result.bindings.find(({ name }) => name === "APP_ATTEST_POLICY");
        policy.text = JSON.stringify({
          ...JSON.parse(policy.text),
          appId: `PU5HXZ4FZ2.${oldTopic}`,
        });
      },
    });
    await assert.rejects(executeDeployment(f.env, f), DeploymentFailure);
    assert.equal(f.count(), 0);
  });

  for (const version of [false, true]) {
    const source = version ? "live version" : "settings";
    test(`rejects a retired trial binding in ${source} before and after ${mode} deployment`, async () => {
      for (const after of [false, true]) {
        const f = fixture({
          publicProduction,
          mode,
          mutate(url, result) {
            if (
              result.bindings &&
              url.pathname.includes("/versions/") === version &&
              f.count() > 0 === after
            )
              result.bindings.push({ name: "PUBLIC_TRIAL", type: "plain_text", text: "{}" });
          },
        });
        await assert.rejects(executeDeployment(f.env, f), DeploymentFailure);
        assert.equal(f.count(), Number(after));
      }
    });

    test(`rejects stale or mismatched ${source} before and after ${mode} deployment`, async () => {
      for (const after of [false, true]) {
        for (const [name, change] of [
          ["APNS_TOPICS", oldTopic],
          ["APNS_TOPICS", "com.example.Other"],
          ["APP_ATTEST_POLICY", { appId: `PU5HXZ4FZ2.${oldTopic}` }],
          ["APP_ATTEST_POLICY", { appId: "PU5HXZ4FZ2.com.example.Other" }],
          ["APP_ATTEST_POLICY", { environment: publicProduction ? "development" : "production" }],
          ["APP_ATTEST_POLICY", { mode: "required_with_invite" }],
          ["APP_ATTEST_POLICY", { bundleVersions: ["7", "4"] }],
        ]) {
          const f = fixture({
            publicProduction,
            mode,
            mutate(url, result) {
              if (
                !result.bindings ||
                url.pathname.includes("/versions/") !== version ||
                f.count() > 0 !== after
              )
                return;
              const field = result.bindings.find((binding) => binding.name === name);
              field.text =
                typeof change === "string"
                  ? change
                  : JSON.stringify({ ...JSON.parse(field.text), ...change });
            },
          });
          await assert.rejects(executeDeployment(f.env, f), DeploymentFailure);
          assert.equal(f.count(), Number(after));
        }
      }
    });
  }
}

test("accepts an equivalent App Attest policy with reordered fields before deployment", async () => {
  const f = fixture({
    mutate(_url, result) {
      if (!result.bindings || f.count() !== 0) return;
      const policy = result.bindings.find(({ name }) => name === "APP_ATTEST_POLICY");
      const { appId, mode, environment } = JSON.parse(policy.text);
      policy.text = JSON.stringify({ environment, mode, appId });
    },
  });
  assert.equal((await executeDeployment(f.env, f)).status, "sandbox_deployed");
});

test("rejects an invite secret, wrong database or queue, or backlog before production deployment", async () => {
  for (const change of [
    (url, result) => {
      if (url.pathname.endsWith("/settings"))
        result.bindings.push({ name: "ENROLLMENT_INVITE_CODE", type: "secret_text" });
    },
    (url, result) => {
      if (url.pathname.includes("/d1/database/"))
        result.name = "notification-service-prod-verification";
    },
    (url, result) => {
      if (url.pathname.includes("/workers/workers/"))
        result.subdomain.url = `https://${publicEnv.WORKER_NAME}.other.workers.dev`;
    },
    (url, result) => {
      if (url.pathname.endsWith("/metrics")) result.backlog_count = 1;
    },
    (url, result) => {
      if (url.pathname.endsWith(`/queues/${publicEnv.CF_QUEUE_ID}`))
        result.queue_name = "notification-apns-prod-verification";
    },
  ]) {
    const f = fixture({ publicProduction: true, bootstrap: true, mutate: change });
    await assert.rejects(executeDeployment(f.env, f));
    assert.equal(f.count(), 0);
  }
});

test("accepts the DeviceCheck key in production only as a secret", async () => {
  for (const bootstrap of [true, false])
    for (const type of ["secret_text", "plain_text"]) {
      const f = fixture({
        publicProduction: true,
        bootstrap,
        mutate(url, result) {
          if (url.pathname.endsWith("/settings"))
            result.bindings.push({ name: "DEVICE_CHECK_KEY", type });
        },
      });
      if (type === "secret_text") await executeDeployment(f.env, f);
      else await assert.rejects(executeDeployment(f.env, f));
      assert.equal(f.count() > 0, type === "secret_text");
    }
});

test("blocks initial production deployment if the queue has another consumer", async () => {
  const f = fixture({
    publicProduction: true,
    bootstrap: true,
    mutate(url, result) {
      if (url.pathname.endsWith(`/queues/${publicEnv.CF_QUEUE_ID}`)) {
        result.consumers_total_count = 1;
        result.consumers = [{ type: "http_pull" }];
      }
    },
  });
  await assert.rejects(executeDeployment(f.env, f));
  assert.equal(f.count(), 0);
});
test("deploys the maintenance entry point with closed switches and a revision marker", async () => {
  const f = fixture({
    publicProduction: true,
    mode: "maintenance",
    inspectWritten(config) {
      assert.ok(config.main.endsWith("/src/d1-maintenance.ts"));
      assert.equal(config.vars.PUBLIC_D1_MAINTENANCE_SHA, sha);
      assert.equal(config.vars.PUBLIC_ENROLLMENT_ENABLED, "false");
      assert.equal(config.vars.PUBLIC_DELIVERY_ENABLED, "false");
    },
  });
  assert.equal(
    (await executeDeployment(f.env, f)).status,
    "public_production_maintenance_deployed",
  );
  assert.equal(f.count(), 1);
});

test("reopens with the normal entry point and removes the maintenance marker", async () => {
  const f = fixture({
    publicProduction: true,
    mode: "open",
    mutate(_url, result) {
      if (!result.bindings || f.count() !== 0) return;
      result.bindings.push({ name: "PUBLIC_D1_MAINTENANCE_SHA", type: "plain_text", text: sha });
      for (const b of result.bindings)
        if (b.name === "PUBLIC_ENROLLMENT_ENABLED" || b.name === "PUBLIC_DELIVERY_ENABLED")
          b.text = "false";
    },
    inspectWritten(config) {
      assert.ok(config.main.endsWith("/src/swift/index.ts"));
      assert.ok(!Object.hasOwn(config.vars, "PUBLIC_D1_MAINTENANCE_SHA"));
    },
  });
  assert.equal((await executeDeployment(f.env, f)).status, "public_production_open_deployed");
  assert.equal(f.count(), 1);
});

test("blocks a migration on a normal pause, a different revision or an invalid marker", async () => {
  for (const value of [undefined, "f".repeat(40), "invalid"]) {
    const f = fixture({
      publicProduction: true,
      migrate: true,
      mutate(url, result) {
        if (!url.pathname.includes("/versions/")) return;
        result.bindings = result.bindings.filter(
          ({ name }) => name !== "PUBLIC_D1_MAINTENANCE_SHA",
        );
        if (value)
          result.bindings.push({
            name: "PUBLIC_D1_MAINTENANCE_SHA",
            type: "plain_text",
            text: value,
          });
      },
    });
    await assert.rejects(executeDeployment(f.env, f));
    assert.equal(f.count(), 0);
  }
});

test("checks the maintenance marker after deployment", async () => {
  const f = fixture({
    publicProduction: true,
    mode: "maintenance",
    mutate(_url, result) {
      if (result.bindings && f.count() > 0)
        result.bindings = result.bindings.filter(
          ({ name }) => name !== "PUBLIC_D1_MAINTENANCE_SHA",
        );
    },
  });
  await assert.rejects(executeDeployment(f.env, f));
  assert.equal(f.count(), 1);
});

test("uses a separate environment for production migrations and leaves the public Worker unchanged", async () => {
  const f = fixture({ publicProduction: true, migrate: true });
  assert.equal((await executeDeployment(f.env, f)).status, "migration_applied");
  assert.ok(f.calls.some((url) => url.endsWith("/environments/production-migrations")));
  assert.ok(
    f.calls.some((url) =>
      url.includes("/workers/scripts/notification-service-production/versions/"),
    ),
  );
  assert.equal(f.count(), 1);
});

test("requires a paused Worker and an empty queue for production migrations", async () => {
  for (const condition of ["open", "trial", "backlog", "split", "missing-token"]) {
    const f = fixture({
      publicProduction: true,
      migrate: true,
      mutate(url, result) {
        if (condition === "split" && url.pathname.endsWith("/deployments"))
          result.deployments[0].versions[0].percentage = 50;
        if (url.pathname.includes("/versions/")) {
          if (condition === "open")
            result.bindings.find(({ name }) => name === "PUBLIC_DELIVERY_ENABLED").text = "true";
          if (condition === "trial")
            result.bindings.push({ name: "PUBLIC_TRIAL", type: "plain_text", text: "{}" });
        }
        if (condition === "backlog" && url.pathname.endsWith("/metrics")) result.backlog_count = 1;
      },
    });
    if (condition === "missing-token") delete f.env.PUBLIC_WORKER_READ_TOKEN;
    await assert.rejects(executeDeployment(f.env, f));
    assert.equal(f.count(), 0);
  }
});

function enrollmentProblem(status, overrides = {}) {
  return Response.json(
    {
      status,
      detail: status === 401 ? "The challenge is invalid." : "Enrollment is not available.",
      request_id: version,
      ...overrides,
    },
    {
      status,
      headers: { "Content-Type": "application/problem+json", "X-Request-Id": version },
    },
  );
}

function switchingFixture(mode, enrollmentResponse, previous = "both") {
  const waits = [];
  const f = fixture({
    publicProduction: true,
    mode,
    enrollmentResponse,
    mutate(url, result) {
      if (!result.bindings || f.count() !== 0) return;
      if (previous === "unchanged" || (previous === "live" && url.pathname.endsWith("/settings")))
        return;
      for (const binding of result.bindings) {
        if (["PUBLIC_ENROLLMENT_ENABLED", "PUBLIC_DELIVERY_ENABLED"].includes(binding.name))
          binding.text = String(mode !== "open");
      }
    },
  });
  return { ...f, waits, wait: async (ms) => waits.push(ms) };
}

// In #123, the closed version answered the enrollment check immediately after reopening.
for (const [mode, delays, expected] of [
  ["open", [5000, 30000], 401],
  ["stop", [5000, 30000], 403],
  ["closed", [35000], 403],
  ["maintenance", [35000], 403],
]) {
  const old = expected === 401 ? 403 : 401;
  test(`retries only the enrollment check while the old production version still responds in ${mode} mode`, async () => {
    for (let stale = 0; stale <= delays.length; stale++) {
      let attempts = 0;
      const f = switchingFixture(mode, () =>
        enrollmentProblem(attempts++ < stale ? old : expected),
      );
      assert.equal(
        (await executeDeployment(f.env, f)).status,
        `public_production_${mode}_deployed`,
      );
      assert.equal(f.count(), 1);
      assert.equal(attempts, stale + 1);
      assert.deepEqual(f.waits, delays.slice(0, stale));
      assert.equal(f.calls.filter((url) => url.endsWith("/health")).length, 1);
      assert.ok(f.calls.filter((url) => !url.startsWith("https://api.github.com/")).length <= 16);
    }
  });

  test(`fails without redeploying if the old production version keeps responding in ${mode} mode`, async () => {
    const f = switchingFixture(mode, () => enrollmentProblem(old));
    await assert.rejects(executeDeployment(f.env, f), DeploymentFailure);
    assert.deepEqual(f.waits, delays);
    assert.equal(
      f.calls.filter((url) => url.endsWith("/v1/enrollments")).length,
      delays.length + 1,
    );
    assert.equal(f.count(), 1);
  });
}

test("skips waiting for stale responses if enrollment is unchanged or settings and the live version already disagree", async () => {
  for (const previous of ["unchanged", "live"]) {
    const f = switchingFixture("open", () => enrollmentProblem(403), previous);
    await assert.rejects(executeDeployment(f.env, f), DeploymentFailure);
    assert.deepEqual(f.waits, []);
  }
});

test("skips retries when the response cannot establish app enrollment status", async () => {
  for (const response of [
    new Response("Forbidden", { status: 403 }),
    new Response("{", { status: 403, headers: { "Content-Type": "application/problem+json" } }),
    new Response(null, { status: 429 }),
    new Response(null, { status: 503 }),
    enrollmentProblem(403, { detail: "Forbidden" }),
    enrollmentProblem(403, { status: 401 }),
    enrollmentProblem(403, { request_id: "22222222-2222-4222-8222-222222222222" }),
    enrollmentProblem(401, { detail: "Enrollment is not available." }),
    enrollmentProblem(403, { extra: "a".repeat(4096) }),
  ]) {
    const f = switchingFixture("open", () => response);
    await assert.rejects(executeDeployment(f.env, f), DeploymentFailure);
    assert.deepEqual(f.waits, []);
    assert.equal(f.calls.filter((url) => url.endsWith("/v1/enrollments")).length, 1);
    assert.equal(f.count(), 1);
  }
});

test("rejects a Cloudflare 403 as evidence that app enrollment is closed", async () => {
  const f = fixture({
    publicProduction: true,
    bootstrap: true,
    enrollmentResponse: () => new Response("Forbidden", { status: 403 }),
  });
  await assert.rejects(executeDeployment(f.env, f));
  assert.equal(f.count(), 1);
});

test("rejects any consumer other than the dedicated Worker after production deployment", async () => {
  const f = fixture({
    publicProduction: true,
    bootstrap: true,
    mutate(url, result) {
      if (url.pathname.endsWith(`/queues/${publicEnv.CF_QUEUE_ID}`) && f.count() === 1) {
        result.consumers[0].script = "other-worker";
      }
    },
  });
  await assert.rejects(executeDeployment(f.env, f));
  assert.equal(f.count(), 1);
});

test("turns on both switches on the closed production Worker and verifies enrollment authentication", async () => {
  const f = fixture({
    publicProduction: true,
    mode: "open",
    mutate(url, result) {
      if (!url.pathname.includes("/versions/") || f.count() !== 0) return;
      for (const binding of result.bindings) {
        if (["PUBLIC_ENROLLMENT_ENABLED", "PUBLIC_DELIVERY_ENABLED"].includes(binding.name))
          binding.text = "false";
      }
    },
  });
  const { config } = deploymentConfig(f.env, f);
  assert.equal(config.vars.PUBLIC_ENROLLMENT_ENABLED, "true");
  assert.equal(config.vars.PUBLIC_DELIVERY_ENABLED, "true");
  assert.equal((await executeDeployment(f.env, f)).status, "public_production_open_deployed");
  assert.equal(f.calls.filter((url) => url.endsWith("/metrics")).length, 1);
});

test("rejects opening production on initial deployment or with queued messages", async () => {
  for (const condition of ["bootstrap", "backlog"]) {
    const f = fixture({
      publicProduction: true,
      mode: "open",
      bootstrap: condition === "bootstrap",
      mutate(url, result) {
        if (condition === "backlog" && url.pathname.endsWith("/metrics")) result.backlog_count = 1;
      },
    });
    await assert.rejects(executeDeployment(f.env, f));
    assert.equal(f.count(), 0);
  }
});

test("stops enrollment and delivery in an emergency regardless of queue backlog", async () => {
  const f = fixture({
    publicProduction: true,
    mode: "stop",
    mutate(url, result) {
      if (url.pathname.endsWith("/metrics")) result.backlog_count = 3;
      if (!result.bindings || f.count() !== 0) return;
      for (const binding of result.bindings) {
        if (["PUBLIC_ENROLLMENT_ENABLED", "PUBLIC_DELIVERY_ENABLED"].includes(binding.name))
          binding.text = "true";
      }
    },
    inspectWritten({ vars }) {
      assert.equal(vars.APNS_TOPICS, newTopic);
      assert.equal(JSON.parse(vars.APP_ATTEST_POLICY).appId, `PU5HXZ4FZ2.${newTopic}`);
      assert.equal(vars.PUBLIC_ENROLLMENT_ENABLED, "false");
      assert.equal(vars.PUBLIC_DELIVERY_ENABLED, "false");
      assert.equal(vars.PUBLIC_TRIAL, undefined);
    },
  });
  assert.equal((await executeDeployment(f.env, f)).status, "public_production_stop_deployed");
  assert.equal(
    f.calls.some((url) => url.endsWith("/metrics")),
    false,
  );
  assert.equal(f.count(), 1);
});

test("rejects duplicate topics even during an emergency shutdown", async () => {
  const f = fixture({
    publicProduction: true,
    mode: "stop",
    mutate(_url, result) {
      if (!result.bindings) return;
      const topic = result.bindings.find(({ name }) => name === "APNS_TOPICS");
      result.bindings.push({ ...topic });
    },
  });
  await assert.rejects(executeDeployment(f.env, f), DeploymentFailure);
  assert.equal(f.count(), 0);
});

test("fails when live delivery settings differ even if the production settings match after deployment", async () => {
  const f = fixture({
    publicProduction: true,
    mode: "open",
    mutate(url, result) {
      if (url.pathname.includes("/versions/") && f.count() === 1) {
        result.bindings.find(({ name }) => name === "PUBLIC_DELIVERY_ENABLED").text = "false";
      }
    },
  });
  await assert.rejects(executeDeployment(f.env, f));
  assert.equal(f.count(), 1);
});

// The job that deploys holds Cloudflare credentials. The program comes from another run, so it must
// not reach the checkout, where it could replace a script or a dependency.
for (const [name, script, inputs] of [
  ["deploy-sandbox.yml", "deploy-sandbox.mjs", []],
  ["deploy-public-production.yml", "deploy-sandbox.mjs public-production", ["public_mode"]],
])
  test(`${name} builds and deploys only the three files of the tested program, taken from outside the checkout`, () => {
    const workflow = readFileSync(
      new URL(`../../../.github/workflows/${name}`, import.meta.url),
      "utf8",
    );
    // Nothing chooses a program any more.
    assert.doesNotMatch(
      workflow,
      /inputs\.program|DEPLOY_PROGRAM|PUBLIC_PRODUCTION_SWIFT_ENABLED|build:swift|deploy-swift|typescript/i,
    );
    assert.deepEqual(
      workflow.match(/^ {6}[a-z_]+:$/gm).map((line) => line.trim().slice(0, -1)),
      [
        "target_sha",
        "confirmation",
        "maintenance_confirmed",
        "operation",
        ...inputs,
        "schema_confirmed",
        "backup_confirmed",
      ],
    );
    assert.match(workflow, /\npermissions:\n {2}contents: read\n {2}actions: read\n\n/);
    const [gate, operate] = workflow.split("\n  operate:\n    needs: gate\n");
    assert.match(
      gate,
      /\n {4}outputs:\n {6}swift_run: \$\{\{ steps\.gate\.outputs\.swift_run \}\}\n/,
    );
    assert.match(gate, /\n {6}- id: gate\n/);
    // Every step of the job with credentials runs for every operation.
    assert.deepEqual(workflow.match(/\bif:.*/g), ["if: github.ref == 'refs/heads/main'"]);
    assert.doesNotMatch(workflow, /continue-on-error/);
    // Inputs reach the steps through env only.
    assert.deepEqual(operate.match(/\$\{\{ *(inputs|github\.event)\b[^}]*\}\}/g), [
      `\${{ inputs.operation == 'migrate' && '${inputs.length ? "production" : "sandbox"}-migrations' || '${inputs.length ? "production" : "sandbox"}' }}`,
    ]);
    // The dry run bundles the program, and the operation deploys what the dry run bundled.
    const steps = [
      "      - run: pnpm install --frozen-lockfile\n",
      "      - uses: actions/download-artifact@",
      "      - name: Take over only the program and record it\n",
      "        run: pnpm build\n",
      `        run: node apps/api/scripts/${script}\n`,
    ];
    const positions = steps.map((step) => {
      assert.equal(operate.split(step).length, 2, step);
      return operate.indexOf(step);
    });
    assert.deepEqual(
      positions,
      positions.toSorted((a, b) => a - b),
    );
    assert.equal(workflow.match(/pnpm build/g).length, 1);
    const [, download] = workflow.split("actions/download-artifact@");
    assert.match(download, /^[a-f0-9]{40} # v[0-9.]+\n {8}with:\n {10}name: wasm\n/);
    assert.match(download, /\n {10}run-id: \$\{\{ needs\.gate\.outputs\.swift_run \}\}\n/);
    assert.match(download, /\n {10}path: \$\{\{ runner\.temp \}\}\/wasm\n/);
    assert.equal(workflow.match(/\bpath:/g).length, 1);
    assert.match(operate, /\n {10}cd "\$RUNNER_TEMP\/wasm\/src\/swift\/generated"\n/);
    const copies = workflow.match(/^ +cp .*$/gm);
    assert.deepEqual(
      copies.map((line) => line.trim()),
      [
        'cp NotificationRelay.wasm instantiate.js runtime.js "$GITHUB_WORKSPACE/apps/api/src/swift/generated/"',
      ],
    );
    assert.match(
      workflow,
      /for file in NotificationRelay\.wasm instantiate\.js runtime\.js; do\n +if \[ ! -f "\$file" \] \|\| \[ -L "\$file" \]; then exit 1; fi\n/,
    );
    assert.match(workflow, /\n {10}SWIFT_RUN: \$\{\{ needs\.gate\.outputs\.swift_run \}\}\n/);
  });
