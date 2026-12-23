import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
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
  // The fourth request asks for swift.yml, whose run also names the program to deploy.
  responses.push({ workflow_runs: [{ ...responses[2].workflow_runs[0], id: 42 }] });
  change(responses);
  let calls = 0;
  return {
    responses,
    count: () => calls,
    fetchImpl: async (url, init) => {
      assert.equal(new URL(url).origin, "https://api.github.com");
      assert.equal(init.redirect, "error");
      assert.equal(init.headers.Authorization, "Bearer synthetic-private");
      return Response.json(responses[calls++] ?? []);
    },
  };
}
test("checks both successful workflows for the same main SHA, the designated reviewer, and an environment restricted to main", async () => {
  const r = remote();
  const result = await checkDeploymentGate(environment(), r);
  assert.deepEqual(result, {
    operation: "deploy",
    environment: "sandbox",
    sha,
    repository: "synthetic/repo",
    swiftRun: "42",
  });
  assert.equal(r.count(), 4);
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
const production = { PUBLIC_PRODUCTION_DEPLOY_ENABLED: "true" };
const migration = {
  DEPLOY_OPERATION: "migrate",
  DEPLOY_CONFIRMATION: `migrate:${sha}`,
  BACKUP_CONFIRMED: "true",
  SCHEMA_CONFIRMED: "false",
};
// Every operation that the two deployment workflows can request.
const operations = [
  ["a sandbox deployment", {}, "sandbox", false],
  ["a sandbox migration", migration, "sandbox-migrations", false],
  ["a closed production deployment", production, "production", true],
  ...["open", "stop"].map((mode) => [
    `a production deployment in ${mode} mode`,
    { ...production, PUBLIC_DEPLOY_MODE: mode, DEPLOY_CONFIRMATION: `deploy-${mode}:${sha}` },
    "production",
    true,
  ]),
  [
    "a production deployment of the maintenance entry",
    {
      ...production,
      PUBLIC_DEPLOY_MODE: "maintenance",
      DEPLOY_CONFIRMATION: `deploy-maintenance:${sha}`,
      BACKUP_CONFIRMED: "true",
      SCHEMA_CONFIRMED: "false",
    },
    "production",
    true,
  ],
  ["a production migration", { ...production, ...migration }, "production-migrations", true],
];
const runDefects = [
  [
    "no run",
    (list) => {
      list.workflow_runs = [];
    },
  ],
  [
    "no list of runs",
    (list) => {
      delete list.workflow_runs;
    },
  ],
  ...Object.entries({
    "a failed run": { conclusion: "failure" },
    "a cancelled run": { conclusion: "cancelled" },
    "a skipped run": { conclusion: "skipped" },
    "a run in progress": { status: "in_progress", conclusion: null },
    "a run on another branch": { head_branch: "other" },
    "a run for a pull request": { event: "pull_request" },
    "a manually started run": { event: "workflow_dispatch" },
    "a run for another SHA": { head_sha: "b".repeat(40) },
  }).map(([name, fields]) => [name, (list) => Object.assign(list.workflow_runs[0], fields)]),
];
const invalidRunIDs = [undefined, null, 0, -1, 1.5, "42", "1\nswift_run=2", 2 ** 53, true, [42]];
for (const [name, extra, target, publicProduction] of operations) {
  const gate = (change = () => {}) => {
    const paths = [];
    const r = remote((responses) => {
      responses[0].name = target;
      if (publicProduction) responses[0].can_admins_bypass = false;
      change(responses);
    });
    const fetchImpl = (url, init) => {
      paths.push(new URL(url));
      return r.fetchImpl(url, init);
    };
    const run = checkDeploymentGate(environment(extra), {
      fetchImpl,
      allowMigration: true,
      publicProduction,
    });
    return { run, paths };
  };
  test(`requires the push runs of ci.yml and swift.yml on main for ${name} and reports the Swift run`, async () => {
    const { run, paths } = gate((responses) => {
      // The first run that passed counts, and its ID is the one reported.
      const [passed] = responses[3].workflow_runs;
      responses[3].workflow_runs = [{ ...passed, id: 7, conclusion: "failure" }, passed];
    });
    const request = await run;
    assert.equal(request.environment, target);
    assert.equal(request.swiftRun, "42");
    assert.equal(Object.hasOwn(request, "program"), false);
    assert.deepEqual(
      paths.slice(2).map((url) => url.pathname),
      ["ci.yml", "swift.yml"].map(
        (workflow) => `/repos/synthetic/repo/actions/workflows/${workflow}/runs`,
      ),
    );
    for (const url of paths.slice(2)) {
      assert.equal(url.searchParams.get("event"), "push");
      assert.equal(url.searchParams.get("head_sha"), sha);
    }
    assert.equal(paths.length, 4);
  });
  for (const [index, workflow] of [
    [2, "ci.yml"],
    [3, "swift.yml"],
  ])
    test(`blocks ${name} unless ${workflow} passed for the same push to main`, async () => {
      for (const [defect, change] of runDefects) {
        const { run, paths } = gate((responses) => change(responses[index]));
        await assert.rejects(run, DeploymentFailure, defect);
        assert.equal(paths.length, index + 1, defect);
      }
    });
  test(`blocks ${name} when the Swift run has an invalid ID`, async () => {
    for (const id of invalidRunIDs) {
      const { run } = gate((responses) => {
        responses[3].workflow_runs[0].id = id;
      });
      await assert.rejects(run, DeploymentFailure, String(id));
    }
  });
}

// The program choice is gone. Its confirmations must not select or approve anything.
const removed = { DEPLOY_PROGRAM: "swift", PUBLIC_PRODUCTION_SWIFT_ENABLED: "true" };
for (const [name, change, publicProduction] of [
  ["deploy-swift in the sandbox", { DEPLOY_CONFIRMATION: `deploy-swift:${sha}` }],
  ["deploy-typescript in the sandbox", { DEPLOY_CONFIRMATION: `deploy-typescript:${sha}` }],
  ["migrate-swift in the sandbox", { ...migration, DEPLOY_CONFIRMATION: `migrate-swift:${sha}` }],
  [
    "deploy-swift in production",
    { ...production, DEPLOY_CONFIRMATION: `deploy-swift:${sha}` },
    true,
  ],
  ...["open", "stop", "maintenance"].flatMap((mode) =>
    [`deploy-swift-${mode}`, `deploy-${mode}-swift`, "deploy-swift"].map((confirmation) => [
      `${confirmation} in production in ${mode} mode`,
      {
        ...production,
        PUBLIC_DEPLOY_MODE: mode,
        DEPLOY_CONFIRMATION: `${confirmation}:${sha}`,
        BACKUP_CONFIRMED: "true",
      },
      true,
    ]),
  ),
  [
    "migrate-swift in production",
    { ...production, ...migration, DEPLOY_CONFIRMATION: `migrate-swift:${sha}` },
    true,
  ],
])
  test(`rejects the removed confirmation ${name} before making any requests`, async () => {
    for (const leftover of [{}, removed]) {
      const r = remote();
      const options = { ...r, publicProduction, allowMigration: true };
      await assert.rejects(
        checkDeploymentGate(environment({ ...change, ...leftover }), options),
        DeploymentFailure,
      );
      assert.equal(r.count(), 0);
    }
  });
test("reads no program choice, so a leftover one cannot change the request or its confirmation", () => {
  for (const [, extra, , publicProduction] of operations) {
    const expected = deploymentRequest(environment(extra), true, publicProduction);
    assert.equal(Object.hasOwn(expected, "program"), false);
    for (const program of ["swift", "typescript", "other", "", "Swift", "typescript "]) {
      const env = environment({
        ...extra,
        DEPLOY_PROGRAM: program,
        PUBLIC_PRODUCTION_SWIFT_ENABLED: "true",
      });
      assert.deepEqual(deploymentRequest(env, true, publicProduction), expected);
      for (const confirmation of ["deploy-swift", `deploy-${program}`, `migrate-${program}`])
        if (`${confirmation}:${sha}` !== env.DEPLOY_CONFIRMATION)
          assert.throws(
            () =>
              deploymentRequest(
                { ...env, DEPLOY_CONFIRMATION: `${confirmation}:${sha}` },
                true,
                publicProduction,
              ),
            DeploymentFailure,
          );
    }
  }
});

const gateScript = fileURLToPath(new URL("./deployment-gate.mjs", import.meta.url));
// Replaces the GitHub API of the gate when it runs as the workflow step.
const stubbedFetch = `data:text/javascript,${encodeURIComponent(
  "const responses = JSON.parse(process.env.TEST_RESPONSES); let calls = 0;" +
    "globalThis.fetch = async () => Response.json(responses[calls++] ?? []);",
)}`;
function gateStep(argument, extra, change, withOutput = true) {
  const folder = mkdtempSync(join(tmpdir(), "deployment-gate-"));
  try {
    const output = join(folder, "output");
    writeFileSync(output, "");
    const result = spawnSync(process.execPath, ["--import", stubbedFetch, gateScript, argument], {
      encoding: "utf8",
      env: {
        ...environment(extra),
        TEST_RESPONSES: JSON.stringify(remote(change).responses),
        ...(withOutput && { GITHUB_OUTPUT: output }),
      },
    });
    return { ...result, output: readFileSync(output, "utf8") };
  } finally {
    rmSync(folder, { recursive: true });
  }
}
for (const [name, extra, target, publicProduction] of operations) {
  const argument = publicProduction ? "public-production" : "service";
  const prepare = (responses) => {
    responses[0].name = target;
    if (publicProduction) responses[0].can_admins_bypass = false;
  };
  test(`the gate step always passes the Swift run to the next job for ${name}`, () => {
    const passed = gateStep(argument, extra, prepare);
    assert.deepEqual(
      [passed.status, passed.stdout, passed.stderr, passed.output],
      [0, "deployment_gate_ok\n", "", "swift_run=42\n"],
    );
    const failed = gateStep(argument, extra, (responses) => {
      prepare(responses);
      responses[3].workflow_runs[0].conclusion = "failure";
    });
    assert.deepEqual(
      [failed.status, failed.stdout, failed.stderr, failed.output],
      [1, "", "deployment_gate_rejected\n", ""],
    );
    // Without the output the next job could not name the run, so the step must not pass.
    assert.equal(gateStep(argument, extra, prepare, false).status, 1);
  });
}

function workflowFile(name) {
  return readFileSync(new URL(`../../../.github/workflows/${name}`, import.meta.url), "utf8");
}
function inOrder(text, steps) {
  const positions = steps.map((step) => {
    assert.equal(text.split(step).length, 2, step);
    return text.indexOf(step);
  });
  assert.deepEqual(
    positions,
    positions.toSorted((a, b) => a - b),
  );
}
// The gate takes a passed run of each workflow as proof that these steps ran for the commit.
for (const name of ["ci.yml", "swift.yml"])
  test(`${name} runs every step on pull requests and on pushes to main`, () => {
    const workflow = workflowFile(name);
    assert.match(workflow, /\non:\n {2}pull_request:\n {2}push:\n {4}branches: \[main\]\n\n/);
    assert.match(workflow, /\npermissions:\n {2}contents: read\n\n/);
    assert.doesNotMatch(
      workflow,
      /\bif:|continue-on-error|pull_request_target|secrets: inherit|paths(-ignore)?:|branches-ignore/,
    );
  });
test("ci.yml runs the static checks and leaves the tests to swift.yml", () => {
  const workflow = workflowFile("ci.yml");
  inOrder(workflow, [
    '"$(go env GOPATH)/bin/actionlint" -color\n',
    "run: pipx run zizmor==",
    "      - run: pnpm install --frozen-lockfile\n",
    "          pnpm --filter @notification-service/db generate\n",
    "          pnpm --filter @notification-service/db exec drizzle-kit generate --config drizzle.qa.config.ts\n",
    '          test -z "$(git status --porcelain -- packages/db/migrations apps/api/qa/migrations)"\n',
    "      - run: pnpm lint\n",
    "      - run: pnpm typecheck\n",
  ]);
  // Both need the compiled program, which this workflow does not have.
  assert.doesNotMatch(workflow, /pnpm (test|build)|download-artifact/);
});
test("swift.yml tests and bundles the program that its build job compiled", () => {
  const workflow = workflowFile("swift.yml");
  const [build, tests] = workflow.split("\n  test:\n    needs: build\n");
  inOrder(build, [
    "      - run: apps/api/scripts/build-wasm.sh\n",
    "      - uses: actions/upload-artifact@",
    "          name: wasm\n",
    "            apps/api/src/swift/generated\n",
    "            apps/api/test-swift/generated\n",
  ]);
  // Deployments download the program for as long as a commit on main may still be deployed.
  assert.match(
    build,
    /\n {10}retention-days: \$\{\{ github\.event_name == 'push' && 90 \|\| 1 \}\}\n/,
  );
  inOrder(tests, [
    "      - run: pnpm install --frozen-lockfile\n",
    "      - uses: actions/download-artifact@",
    "          name: wasm\n",
    "          path: apps/api\n",
    "      - run: pnpm test\n",
    "      - run: pnpm build\n",
  ]);
  // The test job takes the program only from the build job of the same run.
  assert.doesNotMatch(tests, /run-id|build-wasm|test:swift|build:swift/);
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
  assert.equal(r.count(), 5);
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
    assert.equal(r.count(), 5);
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
