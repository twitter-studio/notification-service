import {
  createExecutionContext,
  createScheduledController,
  waitOnExecutionContext,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import swift from "./support/entry";
import { expectRecorded } from "./support/recorded";

// Runs the complete Worker and compares the queries, the logs, and what is left with what the TypeScript
// version did on the same rows.
const workers = { swift };
type Version = keyof typeof workers;
type Row = Record<string, string | number | null>;

/** A value of the length of a hash that is the same in every run, so that the rows can be recorded. */
const hashOf = (name: string) => name.padEnd(43, "A");

const CLEANUP = "17,27,37,47 18 * * *";
const at = (minute: number) => Date.UTC(2026, 10, 10, 18, minute);
const DAY = 24 * 60 * 60 * 1000;

let logs: string[] = [];
beforeEach(() => {
  for (const level of ["log", "info", "error"] as const)
    vi.spyOn(console, level).mockImplementation((value) => {
      // Monitors read the fields of objects, so an object must not become text.
      logs.push(
        typeof value === "string"
          ? `${level} ${value}`
          : `${level}-object ${JSON.stringify(value)}`,
      );
    });
});
afterEach(() => {
  vi.restoreAllMocks();
});

async function observe(version: Version, cron: string, scheduledTime: number, change: object = {}) {
  logs = [];
  const context = createExecutionContext();
  let error = "";
  try {
    await workers[version].scheduled(
      createScheduledController({ cron, scheduledTime }),
      { ...env, ...change } as never,
      context,
    );
    await waitOnExecutionContext(context);
  } catch (thrown) {
    error = String(thrown);
  }
  // The Swift runtime adds a line with the name of the error and repeats it.
  const prefix = "Uncaught error in scheduled: ";
  return {
    logs: logs.filter((line) => line !== `error ${prefix}${error.replace(`Error: ${prefix}`, "")}`),
    error: error.replace(prefix, ""),
  };
}

const isDevicePage = (sql: string) => /^\s*SELECT.*FROM devices WHERE rowid/s.test(sql);

/**
 * Puts each value in the place of its `?`. The TypeScript version numbered its parameters and used some
 * twice, while the relay binds a value for each place.
 */
function withValues(sql: string, values: unknown[]) {
  const rest = [...values];
  const text = sql.replace(/\?/g, () => {
    const value = rest.shift();
    return typeof value === "string" ? `<'${value}'>` : `<${value}>`;
  });
  if (rest.length > 0) throw new Error("More values than parameters");
  return text;
}

/** Records what reaches D1. `answer` replaces the database. */
function recorded(answer?: (sql: string, values: unknown[]) => { rows: Row[]; changes: number }) {
  const queries: unknown[] = [];
  type Statement = { sql: string; values: unknown[] };
  const describe = ({ sql, values }: Statement) =>
    // The relay reads the devices as one row. The TypeScript version read a row for each.
    isDevicePage(sql)
      ? ["a page of devices", values.toSorted((a, b) => Number(a) - Number(b))]
      : withValues(sql.replace(/\s+/g, ""), values);
  const execute = async ({ sql, values }: Statement) => {
    if (!answer)
      return env.DB.prepare(sql)
        .bind(...values)
        .all();
    const { rows, changes } = answer(sql, values);
    return { success: true, results: rows, meta: { changes } };
  };
  const prepare = (sql: string, values: unknown[] = []) => {
    const statement = { sql, values };
    const run = () => {
      queries.push(describe(statement));
      return execute(statement);
    };
    return { ...statement, bind: (...next: unknown[]) => prepare(sql, next), all: run, run };
  };
  const batch = async (statements: Statement[]) => {
    queries.push(statements.map(describe));
    if (answer) return Promise.all(statements.map(execute));
    return env.DB.batch(statements.map(({ sql, values }) => env.DB.prepare(sql).bind(...values)));
  };
  return { queries, DB: { prepare, batch } };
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
const insert = (table: string, row: Row) =>
  env.DB.prepare(
    `INSERT INTO ${table} (${Object.keys(row)}) VALUES (${Object.keys(row).map(() => "?")})`,
  ).bind(...Object.values(row));
type Seed = [table: string, row: Row][];

async function compare(minute: number, seed: Seed) {
  const seen = [];
  for (const version of ["swift"] as const) {
    await env.DB.batch([
      ...tables.map((table) => env.DB.prepare(`DELETE FROM ${table}`)),
      ...seed.map(([table, row]) => insert(table, row)),
    ]);
    const { DB, queries } = recorded();
    const result = await observe(version, CLEANUP, at(minute), { DB });
    const left = await env.DB.batch(
      tables.map((table) => env.DB.prepare(`SELECT * FROM ${table} ORDER BY 1, 2`)),
    );
    seen.push({
      ...result,
      queries,
      left: Object.fromEntries(
        tables.map((table, index) => [table, left[index]?.results as Row[]]),
      ),
    });
  }
  const [sw] = seen;
  if (!sw) throw new Error("not run");
  expectRecorded(sw);
  expect(sw.error).toBe("");
  return sw;
}

/** An account with one row of each kind, last used at `usedAt`. */
function account(
  name: string,
  usedAt: number,
  change: Partial<Record<"account" | "installation" | "credential" | "device", Row>> = {},
): Seed {
  return [
    ["notification_accounts", { id: name, state: "active", created_at: 1, ...change.account }],
    [
      "installations",
      {
        id: `i-${name}`,
        account_id: name,
        public_key: name,
        created_at: 1,
        last_used_at: usedAt,
        ...change.installation,
      },
    ],
    [
      "relay_credentials",
      {
        id: `c-${name}`,
        account_id: name,
        secret_hash: hashOf(`c-${name}`),
        created_at: 1,
        ...change.credential,
      },
    ],
    [
      "devices",
      {
        id: `d-${name}`,
        installation_id: `i-${name}`,
        apns_token_ciphertext: "v1.a.b",
        token_fingerprint: `f1.${name}`,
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
        device_id: `d-${name}`,
        code_hash: hashOf(`v-${name}`),
        token_fingerprint: `f1.${name}`,
        apns_environment: "sandbox",
        topic: "t",
        expires_at: Date.UTC(2027, 0),
        created_at: 1,
      },
    ],
    ["relay_usage", { account_id: name, window_start: 1, count: 1 }],
    [
      "sessions",
      {
        id: `s-${name}`,
        account_id: name,
        installation_id: `i-${name}`,
        token_hash: hashOf(`s-${name}`),
        created_at: 1,
        expires_at: Date.UTC(2027, 0),
      },
    ],
    [
      "installation_attestations",
      {
        installation_id: `i-${name}`,
        key_id: hashOf(`k-${name}`),
        public_key: "k",
        counter: 0,
        app_id: "a",
        environment: "development",
        receipt_ciphertext: "ar1.a",
      },
    ],
    [
      "delivery_dedup",
      { account_id: name, event_key: "e", accepted_at: Date.UTC(2026, 10, 10), updated_at: 1 },
    ],
  ];
}
const ids = (rows: Row[] | undefined, column = "id") => rows?.map((row) => row[column]);

it("deletes events accepted more than seven days ago", async () => {
  const cutoff = at(17) - 7 * DAY;
  const { left, logs } = await compare(17, [
    ...account("a", at(17)),
    ...[-1, 0, 1].map((offset): Seed[number] => [
      "delivery_dedup",
      { account_id: "a", event_key: `k${offset}`, accepted_at: cutoff + offset, updated_at: 1 },
    ]),
  ]);
  expect(ids(left.delivery_dedup, "event_key")).toEqual(["e", "k0", "k1"]);
  expect(logs).toEqual([
    'log {"event":"cleanup","cleanup":"accepted_events","result":{"deleted":1,"capped":false}}',
  ]);
});

it("deletes expired challenges, sessions, and codes, and old revoked credentials", async () => {
  const expired = at(27) - 60_000;
  const revoked = at(27) - 7 * DAY;
  const seed = [-1, 0].flatMap((offset): Seed => {
    const name = `a${offset}`;
    return [
      ...account(name, at(27), { credential: { revoked_at: revoked + offset } }).map(
        ([table, row]): Seed[number] => [
          table,
          "expires_at" in row ? { ...row, expires_at: expired + offset } : row,
        ],
      ),
      ["used_challenges", { nonce: name, expires_at: expired + offset }],
    ];
  });
  const { left, logs } = await compare(27, seed);
  expect(ids(left.used_challenges, "nonce")).toEqual(["a0"]);
  expect(ids(left.sessions)).toEqual(["s-a0"]);
  expect(ids(left.relay_credentials)).toEqual(["c-a0"]);
  expect(ids(left.device_verifications, "device_id")).toEqual(["d-a0"]);
  expect(logs.join()).toContain('"deleted":4,"capped":false');
});

it("deletes devices that APNs refused or that stayed unverified for 30 days", async () => {
  const cutoff = at(37) - 30 * DAY;
  const device = (name: string, change: Row) => account(name, at(37), { device: change });
  const { left, logs } = await compare(37, [
    ...device("invalidated", { state: "invalidated", updated_at: cutoff - 1 }),
    ...device("invalidated-later", { state: "invalidated", updated_at: cutoff }),
    ...device("paused", { state: "disabled_by_user", verified_at: null }),
    ...device("unverified", { verified_at: null, updated_at: cutoff - 1 }),
    ...device("unverified-later", { verified_at: null, updated_at: cutoff }),
    ...device("verified", {}),
  ]);
  const kept = ["d-invalidated-later", "d-paused", "d-unverified-later", "d-verified"];
  expect(ids(left.devices)).toEqual(kept);
  expect(ids(left.device_verifications, "device_id")).toEqual(kept);
  expect(logs.join()).toContain('"deleted":2,"capped":false');
});

it("deletes accounts that nobody used for 180 days", async () => {
  const since = at(47) - 180 * DAY;
  const old = since - 1;
  const receiving = { credential: { last_used_at: since } };
  const { left, logs } = await compare(47, [
    ...account("abandoned", old),
    ...account("used", since),
    ...account("revoked-recently", old, { installation: { revoked_at: since } }),
    ...account("revoked-before", old, { installation: { revoked_at: old } }),
    ...account("disabled", old, { account: { state: "disabled" } }),
    ...account("receiving", old, receiving),
    ...account("receiving-invalidated", old, { ...receiving, device: { state: "invalidated" } }),
    ...account("paused", old, { ...receiving, device: { state: "disabled_by_user" } }),
    ...account("unverified", old, { ...receiving, device: { verified_at: null } }),
    ...account("credential-revoked", old, {
      credential: { last_used_at: since, revoked_at: since },
    }),
    ...account("credential-unused", old, { credential: { last_used_at: old } }),
  ]);
  const states = left.notification_accounts?.filter(({ state }) => state === "deleted");
  const deleted = [
    "abandoned",
    "credential-revoked",
    "credential-unused",
    "paused",
    "revoked-before",
    "unverified",
  ];
  expect(ids(states)).toEqual(deleted);
  expect(new Set(ids(states, "deleted_at"))).toEqual(new Set([at(47)]));
  const kept = ["disabled", "receiving", "receiving-invalidated", "revoked-recently", "used"];
  for (const table of ["installations", "relay_credentials", "sessions", "devices"])
    expect(left[table]).toHaveLength(kept.length);
  expect(ids(left.delivery_dedup, "account_id")).toEqual(kept);
  expect(ids(left.relay_usage, "account_id")).toEqual(kept);
  expect(ids(left.installation_attestations, "installation_id")).toEqual(
    kept.map((name) => `i-${name}`),
  );
  expect(ids(left.device_verifications, "device_id")).toEqual(kept.map((name) => `d-${name}`));
  expect(logs.join()).toContain('"deleted":6,"capped":false');
});

/** A database in which every batch is full, so that only the limits end a cleanup. */
const endless = (sql: string, values: unknown[]) => {
  const numbers = values.filter((value) => typeof value === "number");
  if (!/^\s*SELECT/.test(sql)) return { rows: [{ id: "x" }], changes: 1000 };
  const after = numbers[0] ?? 0;
  const limit = numbers.at(-1) ?? 0;
  const rows = Array.from({ length: limit }, (_, index) => ({
    rowid: after + index + 1,
    id: `id-${after + index + 1}`,
  }));
  if (!sql.includes("json_group_array")) return { rows, changes: 0 };
  const ids = JSON.stringify(rows.map(({ id }) => id));
  return { rows: [{ count: limit, last: after + limit, ids }], changes: 0 };
};
it.each([
  [17, 45, 45_000],
  [27, 45, 60_000],
  [37, 44, 22_000],
  [47, 42, 40],
])("stops at the limit of queries at minute %i", async (minute, count, deleted) => {
  const sw = recorded(endless);
  const seen = await observe("swift", CLEANUP, at(minute), { DB: sw.DB });
  expectRecorded(seen);
  expect(seen.logs.join()).toContain(`"deleted":${deleted},"capped":true`);
  expectRecorded(sw.queries);
  expect(sw.queries).toHaveLength(count);
});

it("continues after an account that cannot be deleted", async () => {
  for (const version of ["swift"] as const) {
    let calls = 0;
    const { DB } = recorded((sql, values) => {
      if (/^\s*UPDATE/.test(sql) && ++calls === 1) throw new Error("D1_ERROR: secret");
      return endless(sql, values);
    });
    const { logs } = await observe(version, CLEANUP, at(47), { DB });
    expect(logs).toEqual([
      'error {"event":"abandoned_account_cleanup_failed"}',
      'log {"event":"cleanup","cleanup":"abandoned_accounts","result":{"deleted":39,"capped":true}}',
    ]);
  }
});

it("continues after a page with a device that registered again", async () => {
  for (const version of ["swift"] as const) {
    const { DB, queries } = recorded((sql, values) => ({ ...endless(sql, values), changes: 999 }));
    const { logs } = await observe(version, CLEANUP, at(37), { DB });
    expect(logs.join()).toContain('"deleted":21978,"capped":true');
    expect(queries).toHaveLength(44);
  }
});

const fail = () => {
  throw new Error("D1_ERROR: secret");
};
const reject = async () => fail();
const rejecting = { bind: () => rejecting, all: reject, run: reject };
it.each(
  [17, 27, 37, 47].flatMap((minute) => [
    [minute, "at once", { prepare: fail }] as const,
    [minute, "later", { prepare: () => rejecting, batch: reject }] as const,
  ]),
)("fails at minute %i without the message of D1 if it fails %s", async (minute, _, DB) => {
  const expected = await observe("swift", CLEANUP, at(minute), { DB });
  expectRecorded(expected);
  expect(expected.error).toBe("Error: cleanup_failed");
  expect(expected.logs).toHaveLength(1);
});

it.each([
  ["0 0 * * *", at(17)],
  [CLEANUP, at(18)],
  [CLEANUP, 0],
  ["", at(17)],
])("rejects the cron %j at %i", async (cron, time) => {
  const { DB, queries } = recorded();
  const expected = await observe("swift", cron, time, { DB });
  expectRecorded(expected);
  expect(expected).toEqual({
    error: "Error: unknown_cron",
    logs: ['error {"event":"unknown_cron"}'],
  });
  expect(queries).toEqual([]);
});

const oldest = new Date(at(5) - 3_300_999);
it.each<[string, () => unknown, string]>([
  ["an empty queue", () => ({ backlogCount: 0, backlogBytes: 0 }), '"oldest_age_seconds":0'],
  [
    "an empty queue with a time",
    () => ({ backlogCount: 0, backlogBytes: 0, oldestMessageTimestamp: oldest }),
    '"oldest_age_seconds":0',
  ],
  [
    "a backlog",
    () => ({ backlogCount: 2, backlogBytes: 100, oldestMessageTimestamp: oldest }),
    '"oldest_age_seconds":3300',
  ],
  [
    "bytes without a count",
    () => ({ backlogCount: 0, backlogBytes: 559, oldestMessageTimestamp: oldest }),
    '"backlog_present":1',
  ],
  [
    "a message from the future",
    () => ({ backlogCount: 1, backlogBytes: 1, oldestMessageTimestamp: new Date(at(6)) }),
    '"oldest_age_seconds":0',
  ],
  ["a backlog without a time", () => ({ backlogCount: 1, backlogBytes: 1 }), "unavailable"],
  [
    "a backlog since 1970",
    () => ({ backlogCount: 1, backlogBytes: 1, oldestMessageTimestamp: new Date(0) }),
    "unavailable",
  ],
  [
    "an invalid time",
    () => ({ backlogCount: 1, backlogBytes: 1, oldestMessageTimestamp: new Date(Number.NaN) }),
    "unavailable",
  ],
  ["a negative count", () => ({ backlogCount: -1, backlogBytes: 0 }), "unavailable"],
  ["negative bytes", () => ({ backlogCount: 0, backlogBytes: -1 }), "unavailable"],
  ["a huge count", () => ({ backlogCount: 2 ** 53, backlogBytes: 0 }), "unavailable"],
  ["no metrics", () => undefined, "unavailable"],
  ["an error", () => Promise.reject(new Error("secret")), "unavailable"],
])("records %s", async (_, metrics, expected) => {
  const change = { APNS_RETRIES: { sendBatch() {}, metrics: async () => metrics() } };
  const sw = await observe("swift", "*/5 * * * *", at(5), change);
  expectRecorded(sw.logs.map(sorted));
  expect(sw.error).toBe("");
  expect(sw.logs.join()).toContain(expected);
  expect(sw.logs.join()).not.toContain("secret");
});
/** The fields come in another order. */
const sorted = (line: string) => {
  const [level = "", ...rest] = line.split(" ");
  return [level, JSON.parse(rest.join(" "))];
};
