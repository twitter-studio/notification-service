import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { checkSnapshot, deploymentConfig, executeDeployment } from "./deploy-sandbox.mjs";
import { DeploymentFailure } from "./deployment-gate.mjs";

const kind = "service",
  sha = "a".repeat(40),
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
  CLOUDFLARE_API_TOKEN: "synthetic-cloudflare-secret",
  CLOUDFLARE_ACCOUNT_ID: "a".repeat(32),
  CF_WORKER_SUBDOMAIN: "synthetic",
  CF_QUEUE_ID: "b".repeat(32),
  WORKER_NAME: kind === "service" ? "notification-service" : "notification-worker",
  D1_DATABASE_ID: "22222222-2222-4222-8222-222222222222",
  X_USER_ID: "123",
  RELAY_URL: "https://relay.example.invalid",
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

function trialResult(sql, params, { appId, topic }) {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(`
      CREATE TABLE notification_accounts AS SELECT 1 AS id, 'active' AS state;
      CREATE TABLE installations AS SELECT 2 AS id, 1 AS account_id, NULL AS revoked_at;
      CREATE TABLE installation_attestations(installation_id, environment, app_id);
      CREATE TABLE devices(installation_id, state, apns_environment, topic, verified_at);
      CREATE TABLE relay_credentials(account_id, id, revoked_at, expires_at);
      INSERT INTO relay_credentials VALUES(1, '11111111-1111-4111-8111-111111111111', NULL, NULL);
    `);
    db.prepare("INSERT INTO installation_attestations VALUES(2, 'production', ?)").run(appId);
    db.prepare("INSERT INTO devices VALUES(2, 'active', 'production', ?, 123)").run(topic);
    return db
      .prepare(sql)
      .get(Object.fromEntries(params.map((value, index) => [index + 1, value])));
  } finally {
    db.close();
  }
}

function fixture({
  mutate = () => {},
  inspectWritten = () => {},
  versionID = version,
  dirty = false,
  migrate = false,
  publicProduction = false,
  bootstrap = false,
  enrollmentResponse,
  trial = {},
  trialDevice = { appId: `PU5HXZ4FZ2.${newTopic}`, topic: newTopic },
  mode,
  stopTweetbot = false,
} = {}) {
  const targetEnv = publicProduction
    ? {
        ...publicEnv,
        ...trial,
        ...(mode && mode !== "closed"
          ? { PUBLIC_DEPLOY_MODE: mode, DEPLOY_CONFIRMATION: `deploy-${mode}:${sha}` }
          : {}),
      }
    : env;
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
  const { config } = deploymentConfig(targetEnv, { publicProduction });
  if (stopTweetbot) {
    assert.equal(mode, "stop");
    config.vars.APNS_TOPICS = oldTopic;
    config.vars.APP_ATTEST_POLICY = JSON.stringify({
      mode: "required",
      environment: "production",
      appId: `PU5HXZ4FZ2.${oldTopic}`,
    });
  }
  const secrets =
    kind === "worker"
      ? ["RELAY_TOKEN", "X_EVENT_ID_SECRET", "X_OAUTH2_CLIENT_SECRET"]
      : [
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
        if (stateRead) assert.equal(options.method, undefined);
        let result;
        if (u.pathname.endsWith("/query")) {
          assert.equal(options.method, "POST");
          const { sql, params } = JSON.parse(options.body);
          if (trial.PUBLIC_TRIAL_RESUME === "true") {
            assert.match(sql, /JOIN installation_attestations/);
            assert.match(sql, /d\.apns_environment = 'production'/);
            if (trial.PUBLIC_TRIAL_RELAY_CREDENTIAL_ID) {
              assert.match(sql, /d\.verified_at IS NOT NULL/);
              assert.equal(params[2], trial.PUBLIC_TRIAL_RELAY_CREDENTIAL_ID);
              assert.equal(params[3], String(Date.parse(trial.PUBLIC_TRIAL_UNTIL)));
            } else assert.equal(params.length, 2);
            result = [{ success: true, results: [trialResult(sql, params, trialDevice)] }];
          } else {
            assert.equal(sql, "SELECT EXISTS(SELECT 1 FROM notification_accounts) AS has_accounts");
            result = [{ success: true, results: [{ has_accounts: 0 }] }];
          }
        } else if (u.pathname.includes("/d1/database/"))
          result = { uuid: env.D1_DATABASE_ID, name: config.d1_databases[0].database_name };
        else if (u.pathname.endsWith("/settings") || u.pathname.includes("/versions/")) {
          result = structuredClone(snapshot);
          if (mutations === 0)
            result.bindings = result.bindings.filter((binding) => binding.name !== "PUBLIC_TRIAL");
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
      return new Response(null, { status: u.pathname === "/health" ? 200 : 404 });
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
test("updates the paused sandbox and verifies the live version, settings, queue, cron, and public endpoints", async () => {
  const f = fixture();
  const result = await executeDeployment(env, f);
  assert.equal(f.count(), 1);
  assert.equal(result.status, "sandbox_deployed");
  assert.equal(result.version, version);
  assert.equal(JSON.stringify(result).includes("secret"), false);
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

const cutover = { DEPLOY_CONFIRMATION: `deploy-tweetbox:${sha}` };

function cutoverFixture(publicProduction, change = () => {}) {
  const f = fixture({
    publicProduction,
    mutate(url, settings) {
      if (!settings.bindings) return;
      const topic = settings.bindings.find(({ name }) => name === "APNS_TOPICS");
      const binding = settings.bindings.find(({ name }) => name === "APP_ATTEST_POLICY");
      const policy = JSON.parse(binding.text);
      const after = f.count() > 0;
      if (!after) {
        topic.text = "com.twitter-studio.Tweetbot";
        policy.appId = "PU5HXZ4FZ2.com.twitter-studio.Tweetbot";
      }
      change({ topic, policy, after, settings, version: url.pathname.includes("/versions/") });
      binding.text = JSON.stringify(policy);
    },
    inspectWritten({ vars }) {
      assert.equal(vars.APNS_TOPICS, "com.twitter-studio.Tweetbox");
      assert.equal(
        JSON.parse(vars.APP_ATTEST_POLICY).appId,
        "PU5HXZ4FZ2.com.twitter-studio.Tweetbox",
      );
    },
  });
  return f;
}

for (const publicProduction of [false, true]) {
  const target = publicProduction ? "production" : "sandbox";
  test(`updates the legacy App ID and topic in ${target} only during an explicit cutover`, async () => {
    const f = cutoverFixture(publicProduction);
    await assert.rejects(executeDeployment(f.env, f));
    assert.equal(f.count(), 0);
    const result = await executeDeployment({ ...f.env, ...cutover }, f);
    assert.equal(
      result.status,
      publicProduction ? "public_production_closed_deployed" : "sandbox_deployed",
    );
    assert.equal(f.count(), 1);
    await assert.rejects(executeDeployment({ ...f.env, ...cutover }, f));
    assert.equal(f.count(), 1);
  });

  test(`rejects unknown IDs, partial updates, environment mismatches, and live version mismatches before the ${target} cutover`, async () => {
    for (const change of [
      ({ topic }) => {
        topic.text = "com.twitter-studio.Tweetbox";
      },
      ({ topic }) => {
        topic.text = "com.example.Other";
      },
      ({ policy }) => {
        policy.appId = "PU5HXZ4FZ2.com.twitter-studio.Tweetbox";
      },
      ({ policy }) => {
        policy.appId = "PU5HXZ4FZ2.com.example.Other";
      },
      ({ policy }) => {
        policy.environment = publicProduction ? "development" : "production";
      },
      ({ policy }) => {
        policy.mode = "required_with_invite";
      },
      ({ version, topic }) => {
        if (version) topic.text = "com.example.Other";
      },
    ]) {
      const f = cutoverFixture(publicProduction, change);
      await assert.rejects(executeDeployment({ ...f.env, ...cutover }, f));
      assert.equal(f.count(), 0);
    }
  });

  test(`fails if settings or the live version retain a legacy ID after the ${target} cutover`, async () => {
    for (const version of [false, true]) {
      for (const oldTopic of [false, true]) {
        const f = cutoverFixture(publicProduction, (state) => {
          if (!state.after || state.version !== version) return;
          if (oldTopic) state.topic.text = "com.twitter-studio.Tweetbot";
          else state.policy.appId = "PU5HXZ4FZ2.com.twitter-studio.Tweetbot";
        });
        await assert.rejects(executeDeployment({ ...f.env, ...cutover }, f));
        assert.equal(f.count(), 1);
      }
    }
  });
}

test("requires closed enrollment and delivery with no active trial in both settings and the live version before production cutover", async () => {
  for (const version of [false, true]) {
    for (const key of ["PUBLIC_ENROLLMENT_ENABLED", "PUBLIC_DELIVERY_ENABLED", "PUBLIC_TRIAL"]) {
      const f = cutoverFixture(true, (state) => {
        if (state.after || state.version !== version) return;
        const { bindings } = state.settings;
        if (key === "PUBLIC_TRIAL") bindings.push({ name: key, type: "plain_text", text: "{}" });
        else bindings.find(({ name }) => name === key).text = "true";
      });
      await assert.rejects(executeDeployment({ ...f.env, ...cutover }, f));
      assert.equal(f.count(), 0);
    }
  }
});

test("refuses to overwrite a legacy ID present only in settings or only in the live version during routine deployment", async () => {
  for (const mode of ["sandbox", "closed", "open", "stop"]) {
    for (const version of [false, true]) {
      const f = fixture({
        publicProduction: mode !== "sandbox",
        mode,
        mutate(url, result) {
          if (!result.bindings || url.pathname.includes("/versions/") !== version) return;
          result.bindings.find(({ name }) => name === "APNS_TOPICS").text = oldTopic;
          const policy = result.bindings.find(({ name }) => name === "APP_ATTEST_POLICY");
          policy.text = JSON.stringify({
            ...JSON.parse(policy.text),
            appId: `PU5HXZ4FZ2.${oldTopic}`,
          });
        },
      });
      await assert.rejects(executeDeployment(f.env, f));
      assert.equal(f.count(), 0);
    }
  }
});

test("rejects cutover combined with initial deployment, trials, opening, emergency shutdown, or migration", async () => {
  for (const options of [
    { bootstrap: true },
    { mode: "open" },
    { mode: "stop" },
    { migrate: true },
    {
      trial: {
        PUBLIC_TRIAL_UNTIL: new Date(Date.now() + 30 * 60_000)
          .toISOString()
          .replace(/\.\d{3}Z$/, "Z"),
        PUBLIC_TRIAL_RESUME: "true",
      },
    },
  ]) {
    const f = fixture({ publicProduction: true, ...options });
    await assert.rejects(executeDeployment({ ...f.env, ...cutover }, f));
    assert.equal(f.count(), 0);
    if (!options.bootstrap) assert.equal(f.calls.length, 0);
  }
});

test("drops the retired sandbox build allowlist and deploys and verifies current settings during routine updates", async () => {
  const versions = ["7", "4"];
  const f = fixture({
    mutate(url, settings) {
      if (!url.pathname.endsWith("/settings") || f.count() !== 0) return;
      const binding = settings.bindings.find(({ name }) => name === "APP_ATTEST_POLICY");
      binding.text = JSON.stringify({ ...JSON.parse(binding.text), bundleVersions: versions });
    },
    inspectWritten(config) {
      assert.equal(JSON.parse(config.vars.APP_ATTEST_POLICY).bundleVersions, undefined);
    },
  });
  assert.equal((await executeDeployment(f.env, f)).status, "sandbox_deployed");
  assert.equal(f.count(), 1);
});

test("rejects a mismatched sandbox App ID or invalid build allowlist before deployment", async () => {
  for (const changes of [
    { appId: "PU5HXZ4FZ2.com.example.other" },
    { bundleVersions: [] },
    { bundleVersions: [7] },
  ]) {
    const f = fixture({
      mutate(url, settings) {
        if (!url.pathname.endsWith("/settings")) return;
        const binding = settings.bindings.find(({ name }) => name === "APP_ATTEST_POLICY");
        binding.text = JSON.stringify({ ...JSON.parse(binding.text), ...changes });
      },
    });
    await assert.rejects(executeDeployment(f.env, f));
    assert.equal(f.count(), 0);
  }
});

for (const [mode, status] of [
  ["closed", "public_production_closed_deployed"],
  ["open", "public_production_open_deployed"],
  ["stop", "public_production_stop_deployed"],
])
  test(`allows a ${mode} deployment to remove the build allowlist from legacy production settings`, async () => {
    const f = fixture({
      publicProduction: true,
      mode,
      mutate(url, settings) {
        if (!url.pathname.match(/\/(settings|versions\/[^/]+)$/) || f.count() !== 0) return;
        const binding = settings.bindings.find(({ name }) => name === "APP_ATTEST_POLICY");
        binding.text = JSON.stringify({ ...JSON.parse(binding.text), bundleVersions: ["7", "4"] });
      },
    });
    assert.equal((await executeDeployment(f.env, f)).status, status);
    assert.equal(f.count(), 1);
  });

test("rejects mismatched App IDs and stale settings after public production deployment", async () => {
  for (const after of [false, true]) {
    const f = fixture({
      publicProduction: true,
      mutate(url, settings) {
        if (!url.pathname.endsWith("/settings") || f.count() > 0 !== after) return;
        const binding = settings.bindings.find(({ name }) => name === "APP_ATTEST_POLICY");
        const policy = JSON.parse(binding.text);
        if (after) policy.bundleVersions = ["1"];
        else policy.appId = "PU5HXZ4FZ2.com.example.other";
        binding.text = JSON.stringify(policy);
      },
    });
    await assert.rejects(executeDeployment(f.env, f));
    assert.equal(f.count(), Number(after));
  }
});

test("requires a protected environment, deadline, and invite hash for a production trial", async () => {
  const trial = {
    PUBLIC_TRIAL_UNTIL: new Date(Date.now() + 30 * 60_000).toISOString().replace(/\.\d{3}Z$/, "Z"),
    PUBLIC_TRIAL_INVITE_HASH: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaA",
  };
  const f = fixture({ publicProduction: true, trial });
  assert.equal((await executeDeployment(f.env, f)).status, "public_production_trial_deployed");
  for (const overrides of [
    { PUBLIC_TRIAL_INVITE_HASH: "" },
    { PUBLIC_TRIAL_INVITE_HASH: "a".repeat(43) },
    { PUBLIC_TRIAL_UNTIL: "2020-01-01T00:00:00Z" },
    { PUBLIC_TRIAL_UNTIL: "2099-01-01T00:00:00Z" },
    {
      DEPLOY_OPERATION: "migrate",
      DEPLOY_CONFIRMATION: `migrate:${sha}`,
      BACKUP_CONFIRMED: "true",
    },
  ]) {
    await assert.rejects(executeDeployment({ ...f.env, ...overrides }, f));
    assert.equal(f.count(), 1);
  }
});

test("blocks a trial with existing registrations and permits a closed deployment to clear trial settings", async () => {
  const trial = {
    PUBLIC_TRIAL_UNTIL: new Date(Date.now() + 30 * 60_000).toISOString().replace(/\.\d{3}Z$/, "Z"),
    PUBLIC_TRIAL_INVITE_HASH: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaA",
  };
  const populated = fixture({
    publicProduction: true,
    trial,
    mutate(url, result) {
      if (url.pathname.endsWith("/query")) result[0].results[0].has_accounts = 1;
    },
  });
  await assert.rejects(executeDeployment(populated.env, populated));
  assert.equal(populated.count(), 0);
  const closing = fixture({
    publicProduction: true,
    mutate(url, settings) {
      if (url.pathname.endsWith("/settings") && closing.count() === 0) {
        settings.bindings.push({
          name: "PUBLIC_TRIAL",
          type: "plain_text",
          text: "previous trial",
        });
      }
    },
  });
  assert.equal(
    (await executeDeployment(closing.env, closing)).status,
    "public_production_closed_deployed",
  );
});

test("limits production retests to one existing eligible device", async () => {
  const trial = {
    PUBLIC_TRIAL_UNTIL: new Date(Date.now() + 30 * 60_000).toISOString().replace(/\.\d{3}Z$/, "Z"),
    PUBLIC_TRIAL_RESUME: "true",
  };
  const valid = fixture({ publicProduction: true, trial });
  assert.equal(
    (await executeDeployment(valid.env, valid)).status,
    "public_production_trial_deployed",
  );
  for (const invalid of [{ accounts: 0 }, { accounts: 2 }, { trial_device: 0 }]) {
    const f = fixture({
      publicProduction: true,
      trial,
      mutate(url, result) {
        if (url.pathname.endsWith("/query")) Object.assign(result[0].results[0], invalid);
      },
    });
    await assert.rejects(executeDeployment(f.env, f));
    assert.equal(f.count(), 0);
  }
  await assert.rejects(
    executeDeployment(
      {
        ...valid.env,
        PUBLIC_TRIAL_INVITE_HASH: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaA",
      },
      valid,
    ),
  );
});

test("excludes devices with a legacy App ID or topic from retests", async () => {
  for (const relay of [false, true]) {
    const trial = {
      PUBLIC_TRIAL_UNTIL: new Date(Date.now() + 30 * 60_000)
        .toISOString()
        .replace(/\.\d{3}Z$/, "Z"),
      PUBLIC_TRIAL_RESUME: "true",
      ...(relay
        ? { PUBLIC_TRIAL_RELAY_CREDENTIAL_ID: "11111111-1111-4111-8111-111111111111" }
        : {}),
    };
    for (const trialDevice of [
      { appId: `PU5HXZ4FZ2.${oldTopic}`, topic: oldTopic },
      { appId: `PU5HXZ4FZ2.${oldTopic}`, topic: newTopic },
      { appId: `PU5HXZ4FZ2.${newTopic}`, topic: oldTopic },
    ]) {
      const f = fixture({ publicProduction: true, trial, trialDevice });
      await assert.rejects(executeDeployment(f.env, f), { name: "ZodError" });
      assert.ok(f.calls.some((url) => url.endsWith("/query")));
      assert.equal(f.count(), 0);
    }
  }
});

test("verifies active credentials and a verified device for live X retests in production", async () => {
  const trial = {
    PUBLIC_TRIAL_UNTIL: new Date(Date.now() + 30 * 60_000).toISOString().replace(/\.\d{3}Z$/, "Z"),
    PUBLIC_TRIAL_RESUME: "true",
    PUBLIC_TRIAL_RELAY_CREDENTIAL_ID: "11111111-1111-4111-8111-111111111111",
  };
  const valid = fixture({ publicProduction: true, trial });
  assert.equal(
    (await executeDeployment(valid.env, valid)).status,
    "public_production_trial_deployed",
  );
  await assert.rejects(executeDeployment({ ...valid.env, PUBLIC_TRIAL_RESUME: "false" }, valid));
  await assert.rejects(
    executeDeployment({ ...valid.env, PUBLIC_TRIAL_RELAY_CREDENTIAL_ID: "invalid" }, valid),
  );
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

test("rejects opening production on initial deployment, during an active trial, or with queued messages", async () => {
  for (const condition of ["bootstrap", "trial", "backlog"]) {
    const f = fixture({
      publicProduction: true,
      mode: "open",
      bootstrap: condition === "bootstrap",
      mutate(url, result) {
        if (condition === "trial" && url.pathname.includes("/versions/"))
          result.bindings.push({ name: "PUBLIC_TRIAL", type: "plain_text", text: "{}" });
        if (condition === "backlog" && url.pathname.endsWith("/metrics")) result.backlog_count = 1;
      },
    });
    await assert.rejects(executeDeployment(f.env, f));
    assert.equal(f.count(), 0);
  }
});

for (const topic of [oldTopic, newTopic]) {
  test(`stops enrollment and delivery in an emergency while preserving ${topic} regardless of queue backlog`, async () => {
    const f = fixture({
      publicProduction: true,
      mode: "stop",
      stopTweetbot: topic === oldTopic,
      mutate(url, result) {
        if (url.pathname.endsWith("/metrics")) result.backlog_count = 3;
        if (!result.bindings || f.count() !== 0) return;
        for (const binding of result.bindings) {
          if (["PUBLIC_ENROLLMENT_ENABLED", "PUBLIC_DELIVERY_ENABLED"].includes(binding.name))
            binding.text = "true";
        }
        result.bindings.push({ name: "PUBLIC_TRIAL", type: "plain_text", text: "{}" });
      },
      inspectWritten({ vars }) {
        assert.equal(vars.APNS_TOPICS, topic);
        assert.equal(JSON.parse(vars.APP_ATTEST_POLICY).appId, `PU5HXZ4FZ2.${topic}`);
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
}

test("rejects unknown IDs, App ID and topic mismatches, and duplicate settings even in an emergency", async () => {
  for (const invalid of ["unknown", "mixed", "duplicate"]) {
    const f = fixture({
      publicProduction: true,
      mode: "stop",
      stopTweetbot: true,
      mutate(_url, result) {
        if (!result.bindings) return;
        const topic = result.bindings.find(({ name }) => name === "APNS_TOPICS");
        if (invalid === "duplicate") result.bindings.push({ ...topic, text: newTopic });
        if (invalid === "mixed") topic.text = newTopic;
        if (invalid === "unknown") {
          topic.text = "com.example.Other";
          const policy = result.bindings.find(({ name }) => name === "APP_ATTEST_POLICY");
          policy.text = JSON.stringify({
            ...JSON.parse(policy.text),
            appId: "PU5HXZ4FZ2.com.example.Other",
          });
        }
      },
    });
    await assert.rejects(executeDeployment(f.env, f));
    assert.equal(f.count(), 0);
  }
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
