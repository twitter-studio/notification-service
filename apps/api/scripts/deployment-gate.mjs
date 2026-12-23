import { appendFileSync } from "node:fs";

export class DeploymentFailure extends Error {
  constructor() {
    super("deployment_rejected");
  }
}

export function publicDeploymentMode(env) {
  const mode = env.PUBLIC_DEPLOY_MODE ?? "closed";
  if (
    !["closed", "open", "stop", "maintenance"].includes(mode) ||
    (mode !== "closed" && env.DEPLOY_OPERATION !== "deploy") ||
    Object.keys(env).some((key) => key === "PUBLIC_TRIAL" || key.startsWith("PUBLIC_TRIAL_"))
  )
    throw new DeploymentFailure();
  return mode;
}

/**
 * Production deploys the Swift version only while the owner keeps `PUBLIC_PRODUCTION_SWIFT_ENABLED` on
 * (ADR-0017). Migrations and the maintenance entry point have no Swift version.
 */
export function deploymentProgram(env, publicProduction = false) {
  const program = env.DEPLOY_PROGRAM ?? "typescript";
  if (program === "typescript") return program;
  if (program !== "swift" || env.DEPLOY_OPERATION !== "deploy") throw new DeploymentFailure();
  if (
    publicProduction &&
    (env.PUBLIC_PRODUCTION_SWIFT_ENABLED !== "true" || env.PUBLIC_DEPLOY_MODE === "maintenance")
  )
    throw new DeploymentFailure();
  return program;
}

export function deploymentRequest(env, allowMigration = false, publicProduction = false) {
  const publicMode = publicProduction ? publicDeploymentMode(env) : "closed";
  const program = deploymentProgram(env, publicProduction);
  const operation = env.DEPLOY_OPERATION;
  const enabled = publicProduction
    ? env.PUBLIC_PRODUCTION_DEPLOY_ENABLED
    : env.SANDBOX_DEPLOY_ENABLED;
  const target = publicProduction ? "production" : "sandbox";
  // The reviewer types the program and the mode, for example deploy-swift-open.
  const confirmation = [
    operation,
    ...(program === "swift" ? [program] : []),
    ...(publicMode === "closed" ? [] : [publicMode]),
  ].join("-");
  const requiresBackup = operation === "migrate" || publicMode === "maintenance";
  if (
    env.GITHUB_ACTIONS !== "true" ||
    env.GITHUB_RUN_ATTEMPT !== "1" ||
    !/^[1-9][0-9]*$/.test(env.GITHUB_RUN_ID ?? "") ||
    env.GITHUB_EVENT_NAME !== "workflow_dispatch" ||
    env.GITHUB_REF !== "refs/heads/main" ||
    enabled !== "true" ||
    !/^[a-f0-9]{40}$/.test(env.GITHUB_SHA ?? "") ||
    env.DEPLOY_SHA !== env.GITHUB_SHA ||
    !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(env.GITHUB_REPOSITORY ?? "") ||
    !/^[A-Za-z0-9-]{1,39}$/.test(env.DEPLOY_REVIEWER ?? "") ||
    !["deploy", ...(allowMigration ? ["migrate"] : [])].includes(operation) ||
    env.DEPLOY_CONFIRMATION !== `${confirmation}:${env.GITHUB_SHA}` ||
    env.MAINTENANCE_CONFIRMED !== "true" ||
    (requiresBackup ? env.BACKUP_CONFIRMED : env.SCHEMA_CONFIRMED) !== "true"
  )
    throw new DeploymentFailure();
  return {
    operation,
    program,
    environment: operation === "migrate" ? `${target}-migrations` : target,
    sha: env.GITHUB_SHA,
    repository: env.GITHUB_REPOSITORY,
  };
}
export async function checkDeploymentGate(
  env,
  {
    fetchImpl = fetch,
    allowMigration = false,
    requireApproval = false,
    publicProduction = false,
  } = {},
) {
  const request = deploymentRequest(env, allowMigration, publicProduction);
  if (!env.GH_TOKEN || /[\r\n]/.test(env.GH_TOKEN)) throw new DeploymentFailure();
  async function get(path) {
    const response = await fetchImpl(`https://api.github.com/repos/${request.repository}/${path}`, {
      headers: {
        Authorization: `Bearer ${env.GH_TOKEN}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2026-03-10",
      },
      redirect: "error",
      signal: AbortSignal.timeout(15000),
    });
    if (response.status !== 200) {
      await response.body?.cancel();
      throw new DeploymentFailure();
    }
    const raw = await response.text();
    if (raw.length > 262144) throw new DeploymentFailure();
    return JSON.parse(raw);
  }
  const environment = await get(`environments/${request.environment}`);
  const reviewer = environment.protection_rules?.find((rule) => rule.type === "required_reviewers");
  if (
    environment.name !== request.environment ||
    (publicProduction && environment.can_admins_bypass !== false) ||
    reviewer?.reviewers?.length !== 1 ||
    !reviewer?.reviewers?.some(
      (value) => value.type === "User" && value.reviewer?.login === env.DEPLOY_REVIEWER,
    ) ||
    environment.deployment_branch_policy?.custom_branch_policies !== true ||
    environment.deployment_branch_policy?.protected_branches !== false
  )
    throw new DeploymentFailure();
  const policies = await get(
    `environments/${request.environment}/deployment-branch-policies?per_page=100`,
  );
  if (
    policies.total_count !== 1 ||
    policies.branch_policies?.length !== 1 ||
    policies.branch_policies[0].name !== "main" ||
    policies.branch_policies[0].type !== "branch"
  )
    throw new DeploymentFailure();
  // The Swift version has its own workflow, which must not block a deployment of the other one.
  for (const workflow of request.program === "swift" ? ["ci.yml", "swift.yml"] : ["ci.yml"]) {
    const { workflow_runs: runs } = await get(
      `actions/workflows/${workflow}/runs?event=push&head_sha=${request.sha}&per_page=5`,
    );
    const passed = runs?.find(
      (run) =>
        run.head_sha === request.sha &&
        run.event === "push" &&
        run.head_branch === "main" &&
        run.status === "completed" &&
        run.conclusion === "success",
    );
    if (!passed) throw new DeploymentFailure();
    // The deployment uses the program that this run compiled and tested.
    if (workflow === "swift.yml") {
      if (!Number.isSafeInteger(passed.id) || passed.id <= 0) throw new DeploymentFailure();
      request.swiftRun = String(passed.id);
    }
  }
  if (requireApproval) {
    const history = await get(`actions/runs/${env.GITHUB_RUN_ID}/approvals`);
    if (
      !Array.isArray(history) ||
      !history.some(
        (entry) =>
          entry.state === "approved" &&
          entry.user?.login === env.DEPLOY_REVIEWER &&
          entry.environments?.some((value) => value.name === request.environment),
      )
    )
      throw new DeploymentFailure();
  }
  return request;
}
if (import.meta.main) {
  try {
    const publicProduction = process.argv[2] === "public-production";
    const { swiftRun } = await checkDeploymentGate(process.env, {
      allowMigration: publicProduction || process.argv[2] === "service",
      publicProduction,
    });
    if (swiftRun) appendFileSync(process.env.GITHUB_OUTPUT, `swift_run=${swiftRun}\n`);
    console.log("deployment_gate_ok");
  } catch {
    console.error("deployment_gate_rejected");
    process.exitCode = 1;
  }
}
