import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { unlinkSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { experimental_readRawConfig } from "wrangler";
import { z } from "zod";
import {
  checkDeploymentGate,
  DeploymentFailure,
  publicDeploymentMode,
} from "./deployment-gate.mjs";

const tweetboxTopic = "com.twitter-studio.Tweetbox";
const tweetboxAppId = `PU5HXZ4FZ2.${tweetboxTopic}`;
const publicWorker = "notification-service-production";
const publicQueue = "notification-apns-production";
const maintenanceSHA = "PUBLIC_D1_MAINTENANCE_SHA";
const publicBootstrap = "PUBLIC_PRODUCTION_BOOTSTRAP";
const publicSwitches = ["PUBLIC_ENROLLMENT_ENABLED", "PUBLIC_DELIVERY_ENABLED"];
const directory = resolve(import.meta.dirname, "..");
const name = z.string().regex(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/);
const Inputs = z.object({
  CLOUDFLARE_ACCOUNT_ID: z.string().regex(/^[a-f0-9]{32}$/),
  CF_WORKER_SUBDOMAIN: name,
  CF_QUEUE_ID: z.string().regex(/^[a-f0-9]{32}$/),
  WORKER_NAME: name,
  D1_DATABASE_ID: z.uuid(),
});
export function deploymentConfig(env, { publicProduction = false } = {}) {
  const expectedWorker = publicProduction ? publicWorker : "notification-service";
  const input = Inputs.parse(env);
  const configPath = resolve(directory, "wrangler.jsonc");
  const parsed = experimental_readRawConfig({ config: configPath });
  if (parsed.configPath !== configPath || parsed.redirected) throw new DeploymentFailure();
  const config = structuredClone(parsed.rawConfig);
  if ("PUBLIC_TRIAL" in config.vars) throw new DeploymentFailure();
  if (input.WORKER_NAME !== expectedWorker) throw new DeploymentFailure();
  config.name = input.WORKER_NAME;
  config.account_id = input.CLOUDFLARE_ACCOUNT_ID;
  // Set the entry here so that the deployment does not depend on what the file names.
  config.main = resolve(directory, "src/swift/index.ts");
  config.send_metrics = false;
  config.preview_urls = false;
  config.workers_dev = true;
  if (publicProduction) {
    const database = config.d1_databases[0];
    if (input.D1_DATABASE_ID.toLowerCase() === database.database_id) throw new DeploymentFailure();
    database.database_name = expectedWorker;
    config.queues.producers[0].queue = publicQueue;
    config.queues.consumers[0].queue = publicQueue;
    config.limits = { cpu_ms: 1000 };
    for (const limit of config.ratelimits)
      limit.namespace_id = String(Number(limit.namespace_id) + 200);
    const keyChecks = z
      .strictObject({
        fingerprint: z.string().regex(/^[a-f0-9]{16}$/),
        keys: z.strictObject({ production: z.string().regex(/^[a-f0-9]{16}$/) }),
      })
      .parse(JSON.parse(env.PROD_DEVICE_TOKEN_KEY_CHECKS));
    const sandboxChecks = JSON.parse(config.vars.DEVICE_TOKEN_KEY_CHECKS);
    const otherChecks = [sandboxChecks.fingerprint, ...Object.values(sandboxChecks.keys)];
    // We retired the verification deployment on 2026-11-12. Keep its KCV (key ID
    // prod-verification) in the production and production-migrations environment variables to
    // prevent reuse of the retired key in production.
    const verificationChecks = z
      .strictObject({
        fingerprint: z.string().regex(/^[a-f0-9]{16}$/),
        keys: z.strictObject({ "prod-verification": z.string().regex(/^[a-f0-9]{16}$/) }),
      })
      .parse(JSON.parse(env.VERIFICATION_DEVICE_TOKEN_KEY_CHECKS));
    otherChecks.push(verificationChecks.fingerprint, ...Object.values(verificationChecks.keys));
    const checks = [keyChecks.fingerprint, keyChecks.keys.production];
    if (
      new Set(checks).size !== checks.length ||
      checks.some((value) => otherChecks.includes(value))
    )
      throw new DeploymentFailure();
    config.vars.DEVICE_TOKEN_KEY_CHECKS = JSON.stringify(keyChecks);
    config.vars.APP_ATTEST_POLICY = JSON.stringify({
      mode: "required",
      environment: "production",
      appId: tweetboxAppId,
    });
    const mode = publicDeploymentMode(env);
    if (mode === "maintenance") config.main = resolve(directory, "src/d1-maintenance.ts");
    if (mode === "maintenance" || env.DEPLOY_OPERATION === "migrate")
      config.vars[maintenanceSHA] = z
        .string()
        .regex(/^[a-f0-9]{40}$/)
        .parse(env.DEPLOY_SHA);
    const enabled = String(mode === "open");
    for (const key of publicSwitches) config.vars[key] = enabled;
  }
  config.d1_databases[0].database_id = input.D1_DATABASE_ID;
  config.d1_databases[0].migrations_dir = resolve(directory, "../../packages/db/migrations");
  if (config.vars.APNS_TOPICS !== tweetboxTopic) throw new DeploymentFailure();
  z.strictObject({
    mode: z.literal(publicProduction ? "required" : "invite_only"),
    environment: z.literal(publicProduction ? "production" : "development"),
    appId: z.literal(tweetboxAppId),
  }).parse(JSON.parse(config.vars.APP_ATTEST_POLICY));
  return {
    config,
    input,
    origin: `https://${input.WORKER_NAME}.${input.CF_WORKER_SUBDOMAIN}.workers.dev`,
  };
}
const ExpectedSecrets = [
  "APNS_PROVIDER_KEYS",
  "CHALLENGE_SIGNING_KEY",
  "DEVICE_TOKEN_FINGERPRINT_KEY",
  "DEVICE_TOKEN_KEYS",
  "ENROLLMENT_INVITE_CODE",
];
// Enrollment with DeviceCheck is off without this secret (ADR-0014).
const OptionalSecrets = ["DEVICE_CHECK_KEY"];
function expectedSecrets(publicProduction) {
  return publicProduction
    ? ExpectedSecrets.filter((name) => name !== "ENROLLMENT_INVITE_CODE")
    : ExpectedSecrets;
}
function checkSecrets(bindings, publicProduction) {
  const expected = expectedSecrets(publicProduction);
  if (
    expected.some(
      (name) =>
        !bindings.some((binding) => binding.name === name && binding.type === "secret_text"),
    ) ||
    (publicProduction &&
      bindings.some(
        (binding) =>
          binding.name === "ENROLLMENT_INVITE_CODE" ||
          (OptionalSecrets.includes(binding.name) && binding.type !== "secret_text") ||
          (binding.type === "secret_text" &&
            ![...expected, ...OptionalSecrets].includes(binding.name)),
      ))
  )
    throw new DeploymentFailure();
}
export function checkSnapshot(
  snapshot,
  config,
  { before = false, publicProduction = false, migration = false } = {},
) {
  const publicPreflight = before && publicProduction && !migration;
  const bindings = z
    .array(
      z.object({
        name: z.string(),
        type: z.string(),
        text: z.string().optional(),
        id: z.string().optional(),
        queue_name: z.string().optional(),
      }),
    )
    .parse(snapshot.bindings);
  const marker = bindings.find(({ name }) => name === maintenanceSHA);
  if (
    marker &&
    (!publicProduction ||
      marker.type !== "plain_text" ||
      !/^[a-f0-9]{40}$/.test(marker.text ?? "") ||
      !publicSwitches.every((key) =>
        bindings.some(
          ({ name, type, text }) => name === key && type === "plain_text" && text === "false",
        ),
      ))
  )
    throw new DeploymentFailure();
  if (
    new Set(bindings.map(({ name }) => name)).size !== bindings.length ||
    bindings.some(({ name }) => name === "PUBLIC_TRIAL") ||
    (publicProduction &&
      bindings.some(
        ({ type, name }) =>
          type === "plain_text" &&
          !Object.hasOwn(config.vars, name) &&
          !(publicPreflight && name === maintenanceSHA),
      ))
  )
    throw new DeploymentFailure();
  for (const [key, value] of Object.entries(config.vars)) {
    if (publicPreflight && key === maintenanceSHA) continue;
    const current = bindings.find(
      (binding) => binding.name === key && binding.type === "plain_text",
    );
    if (!current) throw new DeploymentFailure();
    if (before && !publicProduction && key === "DEVICE_TOKEN_KEY_CHECKS") {
      const schema = z.strictObject({
        fingerprint: z.string().regex(/^[a-f0-9]{16}$/),
        keys: z.record(
          z.string().regex(/^[A-Za-z0-9_-]{1,32}$/),
          z.string().regex(/^[a-f0-9]{16}$/),
        ),
      });
      const oldChecks = schema.parse(JSON.parse(current.text));
      const newChecks = schema.parse(JSON.parse(value));
      if (
        oldChecks.fingerprint !== newChecks.fingerprint ||
        !Object.entries(oldChecks.keys).every(([id, kcv]) => newChecks.keys[id] === kcv)
      )
        throw new DeploymentFailure();
    } else if (before && key === "APP_ATTEST_POLICY") {
      if (!isDeepStrictEqual(JSON.parse(current.text), JSON.parse(value)))
        throw new DeploymentFailure();
    } else if (publicPreflight && publicSwitches.includes(key)) {
      z.enum(["true", "false"]).parse(current.text);
    } else if (current.text !== value) throw new DeploymentFailure();
  }
  if (
    !bindings.some(
      (binding) =>
        binding.type === "queue" &&
        binding.name === config.queues.producers[0].binding &&
        binding.queue_name === config.queues.producers[0].queue,
    )
  )
    throw new DeploymentFailure();
  checkSecrets(bindings, publicProduction);
  if (
    !bindings.some(
      (binding) =>
        binding.type === "d1" &&
        binding.name === "DB" &&
        binding.id === config.d1_databases[0].database_id,
    )
  )
    throw new DeploymentFailure();
}
function singleActiveVersion(deployments) {
  const active = deployments.deployments?.[0]?.versions;
  if (
    active?.length !== 1 ||
    active[0].percentage !== 100 ||
    !z.uuid().safeParse(active[0].version_id).success
  )
    throw new DeploymentFailure();
  return active[0].version_id;
}
function checkPublicQueue(details, config, id, bootstrap) {
  const count = bootstrap ? 0 : 1;
  const { producers = [], consumers = [] } = details;
  if (
    details.queue_id !== id ||
    details.queue_name !== publicQueue ||
    details.producers_total_count !== count ||
    details.consumers_total_count !== count ||
    producers.length !== count ||
    consumers.length !== count ||
    !producers.every((value) => value.type === "worker" && value.script === config.name) ||
    !consumers.every(
      (value) =>
        value.type === "worker" &&
        (value.script ?? value.script_name) === config.name &&
        (value.script_name === undefined || value.script_name === config.name),
    )
  )
    throw new DeploymentFailure();
}

class EnrollmentCheckFailure extends DeploymentFailure {}

async function enrollmentStatus(response, origin) {
  const result = await response(`${origin}/v1/enrollments`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ challenge: "", public_key: "", signature: "" }),
  });
  if (
    ![401, 403].includes(result.status) ||
    result.headers.get("Content-Type")?.split(";")[0]?.trim() !== "application/problem+json"
  ) {
    await result.body?.cancel();
    throw new DeploymentFailure();
  }
  const raw = await result.text();
  if (raw.length > 4096) throw new DeploymentFailure();
  const problem = JSON.parse(raw);
  if (
    problem.status !== result.status ||
    problem.detail !==
      (result.status === 401 ? "The challenge is invalid." : "Enrollment is not available.") ||
    !z.uuid().safeParse(problem.request_id).success ||
    problem.request_id !== result.headers.get("X-Request-Id")
  )
    throw new DeploymentFailure();
  return result.status;
}

async function checkEnrollment(response, origin, mode, enrollmentChanged, wait) {
  const expected = mode === "open" ? 401 : 403;
  const delays = enrollmentChanged
    ? mode === "closed" || mode === "maintenance"
      ? [35000]
      : [5000, 30000]
    : [];
  for (let attempt = 0; ; attempt++) {
    if ((await enrollmentStatus(response, origin)) === expected) return;
    if (attempt === delays.length) throw new DeploymentFailure();
    console.warn("public_enrollment_previous_state_retry");
    await wait(delays[attempt]);
  }
}

export async function executeDeployment(
  env,
  {
    fetchImpl = fetch,
    wait = setTimeout,
    runCommand = (command, args, options) => spawnSync(command, args, options),
    publicProduction = false,
  } = {},
) {
  const request = await checkDeploymentGate(env, {
    fetchImpl,
    allowMigration: true,
    requireApproval: true,
    publicProduction,
  });
  // The program was downloaded from the run that the first gate found. A missing value fails too.
  if (!request.swiftRun || request.swiftRun !== env.SWIFT_RUN) throw new DeploymentFailure();
  const { config, input, origin } = deploymentConfig(env, { publicProduction });
  const publicMode = publicProduction ? publicDeploymentMode(env) : "closed";
  if (!env.CLOUDFLARE_API_TOKEN || /[\r\n]/.test(env.CLOUDFLARE_API_TOKEN))
    throw new DeploymentFailure();
  const source = runCommand("git", ["rev-parse", "HEAD"], { cwd: directory, encoding: "utf8" });
  const dirty = runCommand("git", ["status", "--porcelain"], { cwd: directory, encoding: "utf8" });
  if (
    source.status !== 0 ||
    source.stdout.trim() !== request.sha ||
    dirty.status !== 0 ||
    dirty.stdout.trim()
  )
    throw new DeploymentFailure();
  let calls = 0;
  async function response(url, options = {}) {
    if (++calls > 16) throw new DeploymentFailure();
    const result = await fetchImpl(url, {
      ...options,
      redirect: "error",
      signal: AbortSignal.timeout(15000),
    });
    return result;
  }
  async function api(path, token = env.CLOUDFLARE_API_TOKEN) {
    const result = await response(
      `https://api.cloudflare.com/client/v4/accounts/${input.CLOUDFLARE_ACCOUNT_ID}/${path}`,
      {
        headers: {
          Authorization: `Bearer ${token}`,
        },
      },
    );
    if (result.status !== 200) {
      await result.body?.cancel();
      throw new DeploymentFailure();
    }
    const raw = await result.text();
    if (raw.length > 262144) throw new DeploymentFailure();
    const root = JSON.parse(raw);
    if (root.success !== true) throw new DeploymentFailure();
    return root.result;
  }
  const worker = `workers/scripts/${config.name}`;
  const queue = `queues/${input.CF_QUEUE_ID}`;
  if (publicProduction || request.operation === "migrate") {
    const db = await api(`d1/database/${input.D1_DATABASE_ID}`);
    if (db.uuid !== input.D1_DATABASE_ID || db.name !== config.d1_databases[0].database_name)
      throw new DeploymentFailure();
  }
  const migration = request.operation === "migrate";
  const stateToken = publicProduction && migration ? env.PUBLIC_WORKER_READ_TOKEN : undefined;
  if (
    publicProduction &&
    migration &&
    (!stateToken || /[\r\n]/.test(stateToken) || stateToken === env.CLOUDFLARE_API_TOKEN)
  )
    throw new DeploymentFailure();
  const stateApi = (path) => api(path, stateToken);
  async function versionSettings(version) {
    const details = await stateApi(`${worker}/versions/${version}`);
    if (details.id !== version || !details.resources) throw new DeploymentFailure();
    return details.resources;
  }
  let enrollmentChanged = false;
  if (!migration || publicProduction) {
    if (publicProduction) {
      const workerRecord = await stateApi(`workers/workers/${config.name}`);
      if (workerRecord?.name !== config.name || workerRecord.subdomain?.url !== origin)
        throw new DeploymentFailure();
    }
    const active = singleActiveVersion(await stateApi(`${worker}/deployments`));
    const version = await versionSettings(active);
    const snapshots = migration ? [version] : [version, await stateApi(`${worker}/settings`)];
    const bootstrap =
      publicProduction &&
      snapshots.every((snapshot) =>
        snapshot.bindings?.some(
          (binding) =>
            binding.name === publicBootstrap &&
            binding.type === "plain_text" &&
            binding.text === "true",
        ),
      );
    if (bootstrap) {
      if (publicMode !== "closed") throw new DeploymentFailure();
      for (const { bindings } of snapshots) {
        const required = bindings.filter(({ name }) => !OptionalSecrets.includes(name));
        if (required.length !== expectedSecrets(publicProduction).length + 1)
          throw new DeploymentFailure();
        checkSecrets(bindings, publicProduction);
      }
    } else {
      for (const snapshot of snapshots) {
        checkSnapshot(snapshot, config, { before: true, publicProduction, migration });
      }
      enrollmentChanged =
        publicProduction &&
        snapshots.every(({ bindings }) =>
          bindings.some(
            ({ name, text }) =>
              name === "PUBLIC_ENROLLMENT_ENABLED" &&
              text !== config.vars.PUBLIC_ENROLLMENT_ENABLED,
          ),
        );
    }
    const details = await stateApi(queue);
    if (publicProduction) checkPublicQueue(details, config, input.CF_QUEUE_ID, bootstrap);
    if (details.queue_name !== config.queues.producers[0].queue) throw new DeploymentFailure();
    if (publicMode !== "stop") {
      const metrics = await stateApi(`${queue}/metrics`);
      if (metrics.backlog_count !== 0 || metrics.backlog_bytes !== 0) throw new DeploymentFailure();
    }
  }
  const path = resolve(directory, `.sandbox-deploy-${randomUUID()}.jsonc`);
  try {
    writeFileSync(path, JSON.stringify(config), { mode: 0o600, flag: "wx" });
    const args =
      request.operation === "migrate"
        ? [
            "exec",
            "wrangler",
            "d1",
            "migrations",
            "apply",
            config.d1_databases[0].database_name,
            "--remote",
            "--config",
            path,
          ]
        : ["exec", "wrangler", "deploy", "--config", path];
    // Do not forward raw Wrangler output to logs. It can include vars and API error bodies.
    const runtimeEnv = { ...env, CI: "true", NO_COLOR: "1", WRANGLER_SEND_METRICS: "false" };
    for (const key of [
      "GH_TOKEN",
      "GITHUB_TOKEN",
      "CLOUDFLARE_API_KEY",
      "CLOUDFLARE_EMAIL",
      "PUBLIC_WORKER_READ_TOKEN",
    ])
      delete runtimeEnv[key];
    const result = runCommand("pnpm", args, {
      cwd: directory,
      encoding: "utf8",
      timeout: 180000,
      maxBuffer: 1024 * 1024,
      env: runtimeEnv,
    });
    if (result.status !== 0) throw new DeploymentFailure();
    if (request.operation === "migrate") return { status: "migration_applied", sha: request.sha };
    const version = result.stdout.match(
      /Current Version ID:\s*([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})/i,
    )?.[1];
    if (!version) throw new DeploymentFailure();
    checkSnapshot(await api(`${worker}/settings`), config, { publicProduction });
    const deployments = await api(`${worker}/deployments`);
    if (singleActiveVersion(deployments) !== version) throw new DeploymentFailure();
    checkSnapshot(await versionSettings(version), config, { publicProduction });
    if (publicProduction) checkPublicQueue(await api(queue), config, input.CF_QUEUE_ID, false);
    if (publicMode !== "stop" && publicMode !== "open") {
      const metrics = await api(`${queue}/metrics`);
      if (metrics.backlog_count !== 0 || metrics.backlog_bytes !== 0) throw new DeploymentFailure();
    }
    const schedules = await api(`${worker}/schedules`);
    if (
      !config.triggers.crons.every((cron) =>
        schedules.schedules?.some((value) => value.cron === cron),
      )
    )
      throw new DeploymentFailure();
    const health = await response(`${origin}/health`, { method: "GET" });
    await health.body?.cancel();
    if (health.status !== 200) throw new DeploymentFailure();
    if (publicProduction) {
      try {
        await checkEnrollment(response, origin, publicMode, enrollmentChanged, wait);
      } catch {
        throw new EnrollmentCheckFailure();
      }
    }
    return {
      status: publicProduction ? `public_production_${publicMode}_deployed` : "sandbox_deployed",
      sha: request.sha,
      version,
    };
  } finally {
    unlinkSync(path);
  }
}
if (import.meta.main) {
  try {
    console.log(
      JSON.stringify(
        await executeDeployment(process.env, {
          publicProduction: process.argv[2] === "public-production",
        }),
      ),
    );
  } catch (error) {
    if (error instanceof EnrollmentCheckFailure) console.error("public_enrollment_check_failed");
    console.error("sandbox_operation_failed_manual_verification_required");
    process.exitCode = 1;
  }
}
