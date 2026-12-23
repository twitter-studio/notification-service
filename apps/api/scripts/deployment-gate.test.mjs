import assert from "node:assert/strict";
import { test } from "node:test";
import { checkDeploymentGate, DeploymentFailure, deploymentRequest } from "./deployment-gate.mjs";

const sha = "a".repeat(40);
function environment(extra = {}) {
  return {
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
    GH_TOKEN: "synthetic-private",
    ...extra,
  };
}
function remote(change = () => {}) {
  const responses = [
    {
      name: "sandbox",
      protection_rules: [
        { type: "required_reviewers", reviewers: [{ type: "User", reviewer: { login: "owner" } }] },
      ],
      deployment_branch_policy: { custom_branch_policies: true, protected_branches: false },
    },
    { total_count: 1, branch_policies: [{ name: "main", type: "branch" }] },
    {
      workflow_runs: [
        {
          head_sha: sha,
          event: "push",
          head_branch: "main",
          status: "completed",
          conclusion: "success",
        },
      ],
    },
  ];
  change(responses);
  let calls = 0;
  return {
    count: () => calls,
    fetchImpl: async (url, init) => {
      assert.equal(new URL(url).origin, "https://api.github.com");
      assert.equal(init.redirect, "error");
      assert.equal(init.headers.Authorization, "Bearer synthetic-private");
      return Response.json(responses[calls++] ?? []);
    },
  };
}
test("checks successful CI for the same main SHA, the designated reviewer, and an environment restricted to main", async () => {
  const r = remote();
  const result = await checkDeploymentGate(environment(), r);
  assert.equal(result.environment, "sandbox");
  assert.equal(r.count(), 3);
  assert.equal(JSON.stringify(result).includes("private"), false);
});
for (const [key, value] of Object.entries({
  GITHUB_ACTIONS: "false",
  GITHUB_EVENT_NAME: "push",
  GITHUB_REF: "refs/heads/feature",
  SANDBOX_DEPLOY_ENABLED: "false",
  DEPLOY_SHA: "b".repeat(40),
  GITHUB_REPOSITORY: "bad/../path",
  DEPLOY_REVIEWER: "owner?",
  DEPLOY_CONFIRMATION: "deploy:main",
  MAINTENANCE_CONFIRMED: "false",
  SCHEMA_CONFIRMED: "false",
  DEPLOY_OPERATION: "migrate",
}))
  test(`rejects a mismatched ${key} before making any requests`, async () => {
    const r = remote();
    await assert.rejects(checkDeploymentGate(environment({ [key]: value }), r), DeploymentFailure);
    assert.equal(r.count(), 0);
  });
for (const [name, change] of [
  [
    "no reviewer",
    (r) => {
      r[0].protection_rules = [];
    },
  ],
  [
    "the wrong reviewer",
    (r) => {
      r[0].protection_rules[0].reviewers[0].reviewer.login = "other";
    },
  ],
  [
    "all branches allowed",
    (r) => {
      r[0].deployment_branch_policy = null;
    },
  ],
  [
    "a wildcard",
    (r) => {
      r[1].branch_policies[0].name = "*";
    },
  ],
  [
    "an extra branch",
    (r) => {
      r[1].total_count = 2;
    },
  ],
  [
    "a tag named main",
    (r) => {
      r[1].branch_policies[0].type = "tag";
    },
  ],
  [
    "the wrong SHA",
    (r) => {
      r[2].workflow_runs[0].head_sha = "b".repeat(40);
    },
  ],
  [
    "failed CI",
    (r) => {
      r[2].workflow_runs[0].conclusion = "failure";
    },
  ],
  [
    "CI from a pull request",
    (r) => {
      r[2].workflow_runs[0].event = "pull_request";
    },
  ],
  [
    "CI from another branch",
    (r) => {
      r[2].workflow_runs[0].head_branch = "other";
    },
  ],
])
  test(`blocks deployment with ${name}`, async () => {
    await assert.rejects(checkDeploymentGate(environment(), remote(change)), DeploymentFailure);
  });
const swift = { DEPLOY_PROGRAM: "swift", DEPLOY_CONFIRMATION: `deploy-swift:${sha}` };
const swiftProduction = {
  PUBLIC_PRODUCTION_DEPLOY_ENABLED: "true",
  PUBLIC_PRODUCTION_SWIFT_ENABLED: "true",
};
test("deploys the Swift version to production only while its switch is on, under a confirmation that names it", () => {
  for (const [mode, confirmation] of [
    [undefined, "deploy-swift"],
    ["closed", "deploy-swift"],
    ["open", "deploy-swift-open"],
    ["stop", "deploy-swift-stop"],
  ]) {
    const env = environment({
      ...swift,
      ...swiftProduction,
      ...(mode && { PUBLIC_DEPLOY_MODE: mode }),
      DEPLOY_CONFIRMATION: `${confirmation}:${sha}`,
    });
    const request = deploymentRequest(env, true, true);
    assert.deepEqual([request.program, request.environment], ["swift", "production"]);
    // The switch does not let the TypeScript confirmation deploy Swift, or the other way around.
    assert.throws(
      () => deploymentRequest({ ...env, DEPLOY_PROGRAM: "typescript" }, true, true),
      DeploymentFailure,
    );
  }
  // The switch changes nothing for the TypeScript version.
  const typescript = environment({ ...swiftProduction, PUBLIC_DEPLOY_MODE: "open" });
  typescript.DEPLOY_CONFIRMATION = `deploy-open:${sha}`;
  assert.equal(deploymentRequest(typescript, true, true).program, "typescript");
});
test("deploys the Swift version to the sandbox only after its own workflow passed", async () => {
  const paths = [];
  const withSwift = (conclusion, id = 42) => {
    const r = remote((values) => {
      const [run] = values[2].workflow_runs;
      values.push({
        workflow_runs: [
          { ...run, id: 7, conclusion: "failure" },
          { ...run, id, conclusion },
        ],
      });
    });
    const fetchImpl = (url, init) => {
      paths.push(new URL(url).pathname);
      return r.fetchImpl(url, init);
    };
    return checkDeploymentGate(environment(swift), { fetchImpl });
  };
  const request = await withSwift("success");
  assert.equal(request.program, "swift");
  assert.equal(request.swiftRun, "42");
  assert.match(paths[2], /\/ci\.yml\/runs$/);
  assert.match(paths[3], /\/swift\.yml\/runs$/);
  await assert.rejects(withSwift("failure"), DeploymentFailure);
  for (const id of [null, 0, 1.5, "1\nswift_run=2"])
    await assert.rejects(withSwift("success", id), DeploymentFailure);
  assert.equal((await checkDeploymentGate(environment(), remote())).swiftRun, undefined);
});
for (const [name, change, publicProduction] of [
  ["an ordinary confirmation", { DEPLOY_CONFIRMATION: `deploy:${sha}` }],
  ["an unknown program", { DEPLOY_PROGRAM: "other" }],
  ["an empty program", { DEPLOY_PROGRAM: "" }],
  ["a confirmation without the program", { DEPLOY_PROGRAM: "typescript" }],
  [
    "a migration",
    {
      DEPLOY_OPERATION: "migrate",
      DEPLOY_CONFIRMATION: `migrate:${sha}`,
      BACKUP_CONFIRMED: "true",
    },
  ],
  ["production while its switch is off", { PUBLIC_PRODUCTION_DEPLOY_ENABLED: "true" }, true],
  ...["false", "", "TRUE", "1"].map((value) => [
    `production while its switch is "${value}"`,
    { PUBLIC_PRODUCTION_DEPLOY_ENABLED: "true", PUBLIC_PRODUCTION_SWIFT_ENABLED: value },
    true,
  ]),
  [
    "production with an ordinary confirmation",
    {
      ...swiftProduction,
      DEPLOY_CONFIRMATION: `deploy:${sha}`,
    },
    true,
  ],
  [
    "production with the confirmation of another mode",
    {
      ...swiftProduction,
      PUBLIC_DEPLOY_MODE: "open",
    },
    true,
  ],
  [
    "production with the confirmation of the TypeScript version",
    {
      ...swiftProduction,
      PUBLIC_DEPLOY_MODE: "open",
      DEPLOY_CONFIRMATION: `deploy-open:${sha}`,
    },
    true,
  ],
  [
    "the maintenance entry point",
    {
      ...swiftProduction,
      PUBLIC_DEPLOY_MODE: "maintenance",
      DEPLOY_CONFIRMATION: `deploy-swift-maintenance:${sha}`,
      BACKUP_CONFIRMED: "true",
    },
    true,
  ],
  [
    "a production migration",
    {
      ...swiftProduction,
      DEPLOY_OPERATION: "migrate",
      DEPLOY_CONFIRMATION: `migrate-swift:${sha}`,
      BACKUP_CONFIRMED: "true",
    },
    true,
  ],
])
  test(`rejects the Swift version with ${name} before making any requests`, async () => {
    const r = remote();
    const options = { ...r, publicProduction, allowMigration: true };
    await assert.rejects(
      checkDeploymentGate(environment({ ...swift, ...change }), options),
      DeploymentFailure,
    );
    assert.equal(r.count(), 0);
  });
test("rejects a program that it does not know, whatever the confirmation says", () => {
  for (const program of ["other", "", "Swift", "typescript "])
    for (const confirmation of ["deploy", "deploy-swift", `deploy-${program}`])
      assert.throws(
        () =>
          deploymentRequest(
            environment({
              DEPLOY_PROGRAM: program,
              DEPLOY_CONFIRMATION: `${confirmation}:${sha}`,
            }),
          ),
        DeploymentFailure,
      );
});
test("treats a failed GitHub API call as missing protection", async () => {
  await assert.rejects(
    checkDeploymentGate(environment(), {
      fetchImpl: async () => new Response(null, { status: 403 }),
    }),
    DeploymentFailure,
  );
});
test("requires a separate environment and backup confirmation for migrations", () => {
  const env = environment({ DEPLOY_OPERATION: "migrate", DEPLOY_CONFIRMATION: `migrate:${sha}` });
  assert.throws(() => deploymentRequest(env, true), DeploymentFailure);
  assert.equal(
    deploymentRequest({ ...env, BACKUP_CONFIRMED: "true" }, true).environment,
    "sandbox-migrations",
  );
});

for (const type of ["User", "Team"])
  test(`rejects environments where an additional ${type} can approve alone`, async () => {
    await assert.rejects(
      checkDeploymentGate(
        environment(),
        remote((values) => {
          values[0].protection_rules[0].reviewers.push({ type, reviewer: { login: "other" } });
        }),
      ),
      DeploymentFailure,
    );
  });

test("requires the designated reviewer's approval for this run before applying changes", async () => {
  const r = remote();
  await assert.rejects(
    checkDeploymentGate(environment(), { ...r, requireApproval: true }),
    DeploymentFailure,
  );
});
test("rejects bypasses and reruns without approval records", async () => {
  const env = environment({ GITHUB_RUN_ATTEMPT: "2" });
  await assert.rejects(checkDeploymentGate(env, remote()), DeploymentFailure);
});

test("accepts the designated reviewer's approval of this environment", async () => {
  const r = remote((values) =>
    values.push([
      { state: "approved", user: { login: "owner" }, environments: [{ name: "sandbox" }] },
    ]),
  );
  await checkDeploymentGate(environment(), { ...r, requireApproval: true });
  assert.equal(r.count(), 4);
});
for (const entry of [
  { state: "approved", user: { login: "other" }, environments: [{ name: "sandbox" }] },
  { state: "approved", user: { login: "owner" }, environments: [{ name: "other" }] },
  { state: "rejected", user: { login: "owner" }, environments: [{ name: "sandbox" }] },
])
  test(`rejects a different reviewer, a different environment, or a rejection in ${JSON.stringify(entry)}`, async () => {
    const r = remote((values) => values.push([entry]));
    await assert.rejects(
      checkDeploymentGate(environment(), { ...r, requireApproval: true }),
      DeploymentFailure,
    );
  });

test("requires an explicit ban on administrator bypass for public production environments", async () => {
  for (const bypass of [undefined, true, false]) {
    const r = remote((responses) => {
      responses[0].name = "production";
      responses[0].can_admins_bypass = bypass;
    });
    const run = checkDeploymentGate(environment({ PUBLIC_PRODUCTION_DEPLOY_ENABLED: "true" }), {
      ...r,
      publicProduction: true,
    });
    if (bypass === false) assert.equal((await run).environment, "production");
    else await assert.rejects(run, DeploymentFailure);
  }
});

test("rejects the retired cutover confirmation before making any requests", async () => {
  for (const publicProduction of [false, true]) {
    const r = remote();
    const env = environment({
      PUBLIC_PRODUCTION_DEPLOY_ENABLED: "true",
      DEPLOY_CONFIRMATION: `deploy-tweetbox:${sha}`,
    });
    await assert.rejects(checkDeploymentGate(env, { ...r, publicProduction }), DeploymentFailure);
    assert.equal(r.count(), 0);
  }
});

test("rejects retired production settings before making any requests", async () => {
  for (const mode of ["closed", "open", "stop", "maintenance"]) {
    const env = environment({
      PUBLIC_PRODUCTION_DEPLOY_ENABLED: "true",
      PUBLIC_DEPLOY_MODE: mode,
      DEPLOY_CONFIRMATION: mode === "closed" ? `deploy:${sha}` : `deploy-${mode}:${sha}`,
      BACKUP_CONFIRMED: "true",
    });
    assert.equal(deploymentRequest(env, true, true).environment, "production");
    for (const key of ["PUBLIC_TRIAL", "PUBLIC_TRIAL_UNTIL", "PUBLIC_TRIAL_RESUME"]) {
      const r = remote();
      await assert.rejects(
        checkDeploymentGate({ ...env, [key]: "true" }, { ...r, publicProduction: true }),
        DeploymentFailure,
      );
      assert.equal(r.count(), 0);
    }
  }
});

const maintenance = environment({
  PUBLIC_PRODUCTION_DEPLOY_ENABLED: "true",
  PUBLIC_DEPLOY_MODE: "maintenance",
  DEPLOY_CONFIRMATION: `deploy-maintenance:${sha}`,
  BACKUP_CONFIRMED: "true",
  SCHEMA_CONFIRMED: "false",
});

test("requires production approval to deploy maintenance before the schema is ready", async () => {
  for (const approved of ["production", "production-migrations", "sandbox"]) {
    const r = remote((responses) => {
      responses[0].name = "production";
      responses[0].can_admins_bypass = false;
      responses.push([
        { state: "approved", user: { login: "owner" }, environments: [{ name: approved }] },
      ]);
    });
    const run = checkDeploymentGate(maintenance, {
      ...r,
      publicProduction: true,
      requireApproval: true,
    });
    if (approved === "production") assert.equal((await run).environment, "production");
    else await assert.rejects(run, DeploymentFailure);
    assert.equal(r.count(), 4);
  }
});

test("requires maintenance and recovery confirmation for the exact production deploy", () => {
  assert.throws(() => deploymentRequest(maintenance, true), DeploymentFailure);
  for (const invalid of [
    { MAINTENANCE_CONFIRMED: "false" },
    { BACKUP_CONFIRMED: "false", SCHEMA_CONFIRMED: "true" },
    { DEPLOY_CONFIRMATION: `deploy:${sha}` },
    { DEPLOY_CONFIRMATION: `deploy-maintenance:${"b".repeat(40)}` },
    { DEPLOY_OPERATION: "migrate", DEPLOY_CONFIRMATION: `migrate:${sha}` },
  ]) {
    assert.throws(
      () => deploymentRequest({ ...maintenance, ...invalid }, true, true),
      DeploymentFailure,
    );
  }
});

test("backup confirmation cannot replace schema confirmation for other deployments", () => {
  for (const mode of ["closed", "open", "stop"]) {
    const env = {
      ...maintenance,
      PUBLIC_DEPLOY_MODE: mode,
      DEPLOY_CONFIRMATION: mode === "closed" ? `deploy:${sha}` : `deploy-${mode}:${sha}`,
    };
    assert.throws(() => deploymentRequest(env, true, true), DeploymentFailure);
  }
});

test("public migration still requires closed mode and separate backup confirmation", () => {
  const migration = {
    ...maintenance,
    DEPLOY_OPERATION: "migrate",
    PUBLIC_DEPLOY_MODE: "closed",
    DEPLOY_CONFIRMATION: `migrate:${sha}`,
  };
  assert.equal(deploymentRequest(migration, true, true).environment, "production-migrations");
  assert.throws(
    () => deploymentRequest({ ...migration, BACKUP_CONFIRMED: "false" }, true, true),
    DeploymentFailure,
  );
});

test("requires confirmation including the target SHA and operation when opening production or stopping it in an emergency", () => {
  const enabled = { PUBLIC_PRODUCTION_DEPLOY_ENABLED: "true" };
  for (const mode of ["open", "stop"]) {
    const env = environment({
      ...enabled,
      PUBLIC_DEPLOY_MODE: mode,
      DEPLOY_CONFIRMATION: `deploy-${mode}:${sha}`,
    });
    assert.equal(deploymentRequest(env, true, true).environment, "production");
    assert.throws(() => deploymentRequest(env, true), DeploymentFailure);
    for (const invalid of [
      { DEPLOY_CONFIRMATION: `deploy:${sha}` },
      { DEPLOY_OPERATION: "migrate" },
    ]) {
      assert.throws(() => deploymentRequest({ ...env, ...invalid }, true, true), DeploymentFailure);
    }
  }
});
