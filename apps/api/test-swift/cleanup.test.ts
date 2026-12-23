import {
  createExecutionContext,
  createScheduledController,
  waitOnExecutionContext,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DeviceVerificationPush } from "../src/devices/verification";
// The TypeScript version. Remove this import and its entry in `workers` with it.
import typescript from "../src/index";
import type { PushGateway } from "../src/notifications/push";
import { deviceMessage } from "../src/security/installation-key";
import { enrollNewDevice } from "../test/helpers/api";
import { topic, withDevice } from "./support/device";
import swift from "./support/entry";
import { bearer, challengeFor, observed, resetObserved, run, send } from "./support/versions";

// The daily cleanups, run as scheduled events on rows in D1.

const workers = { typescript, swift };
type Version = keyof typeof workers;
const versions = Object.keys(workers) as Version[];
type Row = Record<string, string | number | null>;

const CLEANUP = "17,27,37,47 18 * * *";
const at = (minute: number) => Date.UTC(2026, 10, 10, 18, minute);
const DAY = 24 * 60 * 60 * 1000;
const name = (minute: number) =>
  ({ 17: "accepted_events", 27: "auth_records", 37: "stale_devices", 47: "abandoned_accounts" })[
    minute
  ];
const report = (minute: number, deleted: number, capped: boolean) =>
  `log {"event":"cleanup","cleanup":"${name(minute)}","result":{"deleted":${deleted},"capped":${capped}}}`;

let logs: string[] = [];
beforeEach(() => {
  resetObserved();
  for (const level of ["log", "info", "error"] as const)
    vi.spyOn(console, level).mockImplementation((value) => {
      logs.push(`${level} ${typeof value === "string" ? value : JSON.stringify(value)}`);
    });
});
afterEach(() => {
  vi.restoreAllMocks();
});

/** Runs the cleanup of that minute and returns its logs. Fails if the run throws. */
async function clean(version: Version, minute: number, change: object = {}) {
  logs = [];
  const context = createExecutionContext();
  await workers[version].scheduled(
    createScheduledController({ cron: CLEANUP, scheduledTime: at(minute) }),
    { ...env, ...change } as never,
    context,
  );
  await waitOnExecutionContext(context);
  return logs;
}

type Statement = { sql: string; values: unknown[] };
type Result = { results?: unknown[]; meta: { changes?: number; rows_read?: number } };
type Hooks = {
  /** Runs before each batch. */
  beforeBatch?: () => Promise<unknown>;
  /** Sees each statement that is not part of a batch, with its result. */
  after?: (statement: Statement, result: Result) => void;
  /** Replaces the database. */
  answer?: (sql: string) => { rows: Row[]; changes: number };
};
/** D1 that a test can watch, change between two queries of a cleanup, or replace. */
function database({ beforeBatch, after, answer }: Hooks = {}) {
  let queries = 0;
  const execute = async ({ sql, values }: Statement): Promise<Result> => {
    if (!answer)
      return env.DB.prepare(sql)
        .bind(...values)
        .all();
    const { rows, changes } = answer(sql);
    return { results: rows, meta: { changes } };
  };
  const prepare = (sql: string, values: unknown[] = []) => {
    const statement = { sql, values };
    const all = async () => {
      queries += 1;
      const result = await execute(statement);
      after?.(statement, result);
      return result;
    };
    return { ...statement, bind: (...next: unknown[]) => prepare(sql, next), all, run: all };
  };
  const batch = async (statements: Statement[]) => {
    queries += 1;
    await beforeBatch?.();
    if (answer) return Promise.all(statements.map(execute));
    return env.DB.batch(statements.map(({ sql, values }) => env.DB.prepare(sql).bind(...values)));
  };
  return { DB: { prepare, batch }, queries: () => queries };
}

const tables = [
  "used_challenges",
  "delivery_dedup",
  "relay_usage",
  "device_verifications",
  "devices",
  "relay_credentials",
  "sessions",
  "installation_attestations",
  "installations",
  "notification_accounts",
];
type Seed = [table: string, row: Row][];
/** Replaces every row, because a cleanup looks at whole tables. */
const reset = (seed: Seed = []) =>
  env.DB.batch([
    ...tables.map((table) => env.DB.prepare(`DELETE FROM ${table}`)),
    ...seed.map(([table, row]) =>
      env.DB.prepare(
        `INSERT INTO ${table} (${Object.keys(row)}) VALUES (${Object.keys(row).map(() => "?")})`,
      ).bind(...Object.values(row)),
    ),
  ]);
const rows = async (sql: string, ...values: unknown[]) =>
  (
    await env.DB.prepare(sql)
      .bind(...values)
      .all<Row>()
  ).results;
const count = async (table: string) => (await rows(`SELECT count(*) AS n FROM ${table}`))[0]?.n;

const hashOf = (text: string) => text.padEnd(43, "A");
/** An account with an installation, a credential, a device with a code, and a session. */
function account(
  id: string,
  usedAt: number,
  change: Partial<Record<"account" | "credential" | "device", Row>> = {},
): Seed {
  return [
    ["notification_accounts", { id, state: "active", created_at: 1, ...change.account }],
    [
      "installations",
      { id: `i-${id}`, account_id: id, public_key: id, created_at: 1, last_used_at: usedAt },
    ],
    [
      "relay_credentials",
      {
        id: `c-${id}`,
        account_id: id,
        secret_hash: hashOf(`c-${id}`),
        created_at: 1,
        ...change.credential,
      },
    ],
    [
      "devices",
      {
        id: `d-${id}`,
        installation_id: `i-${id}`,
        apns_token_ciphertext: "v1.a.b",
        token_fingerprint: `f1.${id}`,
        apns_environment: "sandbox",
        topic: "t",
        verified_at: 1,
        updated_at: 1,
        ...change.device,
      },
    ],
    [
      "device_verifications",
      {
        device_id: `d-${id}`,
        code_hash: hashOf(`v-${id}`),
        token_fingerprint: `f1.${id}`,
        apns_environment: "sandbox",
        topic: "t",
        expires_at: Date.UTC(2027, 0),
        created_at: 1,
      },
    ],
    [
      "sessions",
      {
        id: `s-${id}`,
        account_id: id,
        installation_id: `i-${id}`,
        token_hash: hashOf(`s-${id}`),
        created_at: 1,
        expires_at: Date.UTC(2027, 0),
      },
    ],
  ];
}
/** Inserts `count` rows numbered from 1 with one statement. `select` names the number `i`. */
const insertMany = (table: string, columns: string, select: string, total: number) =>
  run(
    `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
     INSERT INTO ${table} (${columns}) SELECT ${select} FROM n`,
    total,
  );

describe.each(versions)("Abandoned accounts in %s", (version) => {
  const since = at(47) - 180 * DAY;
  const old = since - 1;

  it("keeps an account whose app returns between the search and the deletion", async () => {
    await reset(account("a", old));
    const { DB, queries } = database({
      beforeBatch: () => run("UPDATE installations SET last_used_at = ?1 WHERE id = 'i-a'", since),
    });

    expect(await clean(version, 47, { DB })).toEqual([report(47, 0, false)]);

    // The search and one batch, so the app did return in between.
    expect(queries()).toBe(2);
    expect(await rows("SELECT state, deleted_at FROM notification_accounts")).toEqual([
      { state: "active", deleted_at: null },
    ]);
    for (const table of ["installations", "relay_credentials", "devices", "sessions"])
      expect(await count(table), table).toBe(1);
  });

  it("deletes an account that only its credential uses, and skips a deleted one", async () => {
    const withoutDevice = account("no-device", old, {
      credential: { last_used_at: at(47) },
    }).filter(([table]) => !table.startsWith("device"));
    await reset([
      ...withoutDevice,
      ["notification_accounts", { id: "gone", state: "deleted", created_at: 1, deleted_at: 5 }],
    ]);

    expect(await clean(version, 47)).toEqual([report(47, 1, false)]);

    expect(
      await rows("SELECT id, state, deleted_at FROM notification_accounts ORDER BY id"),
    ).toEqual([
      { id: "gone", state: "deleted", deleted_at: 5 },
      { id: "no-device", state: "deleted", deleted_at: at(47) },
    ]);
    for (const table of ["installations", "relay_credentials", "sessions"])
      expect(await count(table), table).toBe(0);
  });

  it("deletes two pages a run in the order of rowid and continues after the last row", async () => {
    // Inserted from a99 down, so that the order of rowid is not the order of the IDs.
    const ids = Array.from({ length: 45 }, (_, index) => `a${String(99 - index)}`);
    await reset(ids.flatMap((id) => account(id, old).slice(0, 2)));
    const [twentieth] = await rows(
      "SELECT rowid FROM notification_accounts ORDER BY rowid LIMIT 1 OFFSET 19",
    );
    const pages: unknown[] = [];
    const { DB, queries } = database({
      after: ({ sql, values }) => {
        // The row to continue after comes before the size of the page.
        if (/^\s*SELECT rowid, id FROM notification_accounts/.test(sql)) pages.push(values.at(-2));
      },
    });
    const active = async () =>
      (
        await rows("SELECT id FROM notification_accounts WHERE state = 'active' ORDER BY rowid")
      ).map(({ id }) => id);

    expect(await clean(version, 47, { DB })).toEqual([report(47, 40, true)]);
    expect(pages).toEqual([0, twentieth?.rowid]);
    expect(queries()).toBe(42);
    expect(await active()).toEqual(ids.slice(40));
    expect(await count("installations")).toBe(5);

    expect(await clean(version, 47)).toEqual([report(47, 5, false)]);
    expect(await active()).toEqual([]);
    expect(await count("installations")).toBe(0);
  });
});

describe.each(versions)("Stale devices in %s", (version) => {
  const cutoff = at(37) - 30 * DAY;

  it.each([
    ["registers again", `UPDATE devices SET updated_at = ${at(37)}`],
    ["is paused", "UPDATE devices SET state = 'disabled_by_user'"],
    ["is verified", `UPDATE devices SET verified_at = ${at(37)}`],
  ])("keeps a device that %s between the search and the deletion", async (_, sql) => {
    const stale = { verified_at: null, updated_at: cutoff - 1 };
    await reset(account("a", at(37), { device: stale }));
    const before = await rows("SELECT * FROM devices");
    expect((await clean(version, 37)).join()).toContain('"deleted":1,');
    await reset(account("a", at(37), { device: stale }));
    const { DB, queries } = database({ beforeBatch: () => run(sql) });

    expect(await clean(version, 37, { DB })).toEqual([report(37, 0, false)]);

    expect(queries()).toBe(2);
    const [left] = await rows("SELECT * FROM devices");
    expect({ ...left, updated_at: 0, state: "", verified_at: 0 }).toEqual({
      ...before[0],
      updated_at: 0,
      state: "",
      verified_at: 0,
    });
    expect(await count("device_verifications")).toBe(1);
  });

  it("continues after the last row of a full page", async () => {
    await reset();
    const total = 1001;
    await insertMany(
      "notification_accounts",
      "id, state, created_at",
      "'a' || i, 'active', 1",
      total,
    );
    await insertMany(
      "installations",
      "id, account_id, public_key, created_at, last_used_at",
      `'i' || i, 'a' || i, 'k' || i, 1, ${at(37)}`,
      total,
    );
    await insertMany(
      "devices",
      "id, installation_id, apns_token_ciphertext, token_fingerprint, apns_environment, topic, updated_at",
      `'d' || i, 'i' || i, 'v1.a.b', 'f1.' || i, 'sandbox', 't', ${cutoff - 1}`,
      total,
    );
    const [thousandth] = await rows("SELECT rowid FROM devices ORDER BY rowid LIMIT 1 OFFSET 999");
    const pages: unknown[] = [];
    const { DB } = database({
      after: ({ sql, values }) => {
        // The row to continue after is the last value.
        if (/^\s*SELECT.*FROM devices WHERE rowid > \?4/s.test(sql)) pages.push(values.at(-1));
      },
    });

    expect(await clean(version, 37, { DB })).toEqual([report(37, total, false)]);

    expect(pages).toEqual([0, thousandth?.rowid]);
    expect(await count("devices")).toBe(0);
  });
});

describe.each(versions)("Accepted events and expired records in %s", (version) => {
  const cutoff = at(17) - 7 * DAY;
  const events = (id: string, prefix: string, acceptedAt: number, total: number) =>
    insertMany(
      "delivery_dedup",
      "account_id, event_key, accepted_at, state, updated_at",
      `'${id}', '${prefix}' || i, ${acceptedAt}, 'done', ${acceptedAt}`,
      total,
    );

  it("deletes more old events than one batch holds in one run", async () => {
    await reset(account("a", at(17)).slice(0, 1));
    await events("a", "old-", cutoff - 1, 1201);
    await events("a", "kept-", cutoff, 1);

    expect(await clean(version, 17)).toEqual([report(17, 1201, false)]);

    expect(await rows("SELECT event_key FROM delivery_dedup")).toEqual([{ event_key: "kept-1" }]);
  });

  it("finds old events without reading the newer ones of another account for each batch", async () => {
    await reset([...account("a", at(17)).slice(0, 1), ...account("z", at(17)).slice(0, 1)]);
    // The old rows come first by rowid and last by the primary key, which starts with the account.
    await events("z", "old-", cutoff - 1, 3200);
    await events("a", "new-", cutoff, 3000);
    let read = 0;
    let statements = 0;
    const { DB } = database({
      after: (_, { meta }) => {
        statements += 1;
        read += meta.rows_read ?? Number.NaN;
      },
    });

    expect(await clean(version, 17, { DB })).toEqual([report(17, 3200, false)]);

    expect(statements).toBe(4);
    // Measured: 4 reads for each deleted row, and the last batch reads the 3,000 newer rows once to learn
    // that nothing is left, which makes 15,800. A search in the order of the primary key would read the
    // newer rows in each of the 4 batches, which makes 24,800. The limit allows less than a second pass.
    expect(read).toBeLessThan(4 * 3200 + 2 * 3000);
    expect(await count("delivery_dedup")).toBe(3000);
  });

  it("goes on while only the challenges fill their batch, and reports that more may be left", async () => {
    const { DB, queries } = database({
      answer: (sql) => ({ rows: [], changes: sql.includes("used_challenges") ? 1000 : 0 }),
    });

    expect(await clean(version, 27, { DB })).toEqual([report(27, 15_000, true)]);

    // 15 rounds of one batch and two statements.
    expect(queries()).toBe(45);
  });
});

describe.each(versions)("A token after its device was removed in %s", (version) => {
  it("can be registered and verified by another account, which then receives pushes", async () => {
    await reset();
    const { owner, token, deviceId, fingerprint } = await withDevice();
    await run(
      "UPDATE devices SET state = 'invalidated', updated_at = ?2 WHERE id = ?1",
      deviceId,
      at(37) - 30 * DAY - 1,
    );

    expect(await clean(version, 37)).toEqual([report(37, 1, false)]);
    expect(await rows("SELECT id FROM devices WHERE token_fingerprint = ?1", fingerprint)).toEqual(
      [],
    );

    const codes: DeviceVerificationPush[] = [];
    const pushes: Parameters<PushGateway>[] = [];
    observed.sendCode = async (push) => {
      codes.push(push);
      return true;
    };
    observed.push = async (...push) => {
      pushes.push(push);
      return { kind: "sent" };
    };
    const next = await enrollNewDevice();
    const id = next.enrolled.installation_id;
    const challenge = await challengeFor("device");
    const device = { apnsEnvironment: "sandbox", topic, apnsToken: token };
    const registered = await send(version, "PUT", `/v1/devices/${id}`, {
      headers: bearer(next),
      body: {
        apns_token: token,
        apns_environment: "sandbox",
        topic,
        challenge,
        signature: await next.device.sign(deviceMessage(challenge, id, device)),
      },
    });
    expect(JSON.parse(registered.text)).toMatchObject({ verified: false, verification_sent: true });
    const verified = await send(version, "POST", `/v1/devices/${id}/verification`, {
      headers: bearer(next),
      body: { code: codes[0]?.code },
    });
    expect(verified.status).toBe(200);
    const relay = (secret: string | undefined) =>
      send(version, "POST", "/v1/notifications", {
        headers: { Authorization: `Bearer ${secret}` },
        body: {
          event_id: `released-${version}`,
          type: "follow",
          route_id: "3b241101-e2bb-4255-8caf-4136c566a962",
          occurred_at: new Date().toISOString(),
        },
      });

    expect((await relay(next.enrolled.relay_secret)).status).toBe(202);
    expect(pushes.map(([target]) => [target.accountId, target.apnsToken])).toEqual([
      [next.enrolled.account_id, token],
    ]);
    expect((await relay(owner.enrolled.relay_secret)).status).toBe(202);
    expect(pushes).toHaveLength(1);
  });
});
