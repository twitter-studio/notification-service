import { env } from "cloudflare:workers";
import {
  beginEvent,
  completeEvent,
  consumeDailyRelayQuota,
  createDb,
  deleteAcceptedEventsBefore,
  EVENT_PROCESSING_LEASE_MS,
  type EventStart,
  findEventState,
  releaseEvent,
  utcDayStart,
} from "@notification-service/db";
import { describe, expect, it } from "vitest";
import { newAccount, testDb } from "./helpers";

/** Return the lease ID assigned at acceptance. Fail the test if the event was rejected. */
function leaseOf(start: EventStart): string {
  if (start.kind !== "accepted") throw new Error(`expected accepted, got ${start.kind}`);
  return start.leaseId;
}

describe("Event deduplication", () => {
  it("accepts each event once per account and distinguishes completed duplicates from deliveries in progress", async () => {
    const db = testDb();
    const alice = await newAccount(db);
    const event = { accountId: alice.accountId, eventKey: "e1" };

    const leaseId = leaseOf(await beginEvent(db, event));
    expect(await beginEvent(db, event)).toEqual({ kind: "in_progress" });
    expect(await completeEvent(db, { ...event, leaseId })).toBe(true);
    expect(await beginEvent(db, event)).toEqual({ kind: "done" });
  });

  it("accepts only one of 20 concurrent submissions", async () => {
    const db = testDb();
    const alice = await newAccount(db);

    const results = await Promise.all(
      Array.from({ length: 20 }, () =>
        beginEvent(db, { accountId: alice.accountId, eventKey: "e1" }),
      ),
    );

    expect(results.filter((result) => result.kind === "accepted")).toHaveLength(1);
  });

  it("treats identical events on different accounts independently", async () => {
    const db = testDb();
    const alice = await newAccount(db);
    const bob = await newAccount(db);

    expect((await beginEvent(db, { accountId: alice.accountId, eventKey: "e1" })).kind).toBe(
      "accepted",
    );
    expect((await beginEvent(db, { accountId: bob.accountId, eventKey: "e1" })).kind).toBe(
      "accepted",
    );
  });

  it("accepts a retry after removing the record of a failed delivery", async () => {
    const db = testDb();
    const alice = await newAccount(db);
    const event = { accountId: alice.accountId, eventKey: "e1" };
    const leaseId = leaseOf(await beginEvent(db, event));

    expect(await releaseEvent(db, { ...event, leaseId })).toBe(true);

    expect((await beginEvent(db, event)).kind).toBe("accepted");
  });

  it("takes over stalled processing records after lease expiry and leaves completed records untouched", async () => {
    const db = testDb();
    const alice = await newAccount(db);
    const stuck = { accountId: alice.accountId, eventKey: "stuck" };
    const finished = { accountId: alice.accountId, eventKey: "finished" };
    const start = new Date("2026-11-04T00:00:00.000Z");
    await beginEvent(db, stuck, start);
    const finishedLease = leaseOf(await beginEvent(db, finished, start));
    await completeEvent(db, { ...finished, leaseId: finishedLease }, start);

    const withinLease = new Date(start.getTime() + EVENT_PROCESSING_LEASE_MS);
    const afterLease = new Date(start.getTime() + EVENT_PROCESSING_LEASE_MS + 1);
    expect((await beginEvent(db, stuck, withinLease)).kind).toBe("in_progress");
    expect((await beginEvent(db, stuck, afterLease)).kind).toBe("accepted");
    // A takeover starts a new processing lease.
    expect((await beginEvent(db, stuck, afterLease)).kind).toBe("in_progress");
    expect((await beginEvent(db, finished, afterLease)).kind).toBe("done");
  });

  it("prevents a previous request from deleting or completing a record after takeover", async () => {
    const db = testDb();
    const alice = await newAccount(db);
    const event = { accountId: alice.accountId, eventKey: "taken-over" };
    const start = new Date("2026-11-04T00:00:00.000Z");
    const first = leaseOf(await beginEvent(db, event, start));
    const second = leaseOf(
      await beginEvent(db, event, new Date(start.getTime() + EVENT_PROCESSING_LEASE_MS + 1)),
    );

    expect(await releaseEvent(db, { ...event, leaseId: first })).toBe(false);
    expect(await completeEvent(db, { ...event, leaseId: first })).toBe(false);
    expect((await beginEvent(db, event, start)).kind).toBe("in_progress");

    // After the new request completes the record, deletion by the original request could cause
    // another delivery.
    expect(await completeEvent(db, { ...event, leaseId: second })).toBe(true);
    expect(await releaseEvent(db, { ...event, leaseId: second })).toBe(false);
    expect((await beginEvent(db, event)).kind).toBe("done");
  });

  it("allows only processing and done states", async () => {
    const db = testDb();
    const alice = await newAccount(db);

    await expect(
      env.DB.prepare(
        "INSERT INTO delivery_dedup (account_id, event_key, state) VALUES (?, 'e', 'other')",
      )
        .bind(alice.accountId)
        .run(),
    ).rejects.toThrow(/CHECK/);
  });

  it("reports missing records as new, stalled ones as stale, completed ones as done, and active ones as in_progress", async () => {
    const db = testDb();
    const alice = await newAccount(db);
    const event = { accountId: alice.accountId, eventKey: "state" };
    const start = new Date("2026-11-04T00:00:00.000Z");

    expect(await findEventState(db, event, start)).toBe("new");
    const leaseId = leaseOf(await beginEvent(db, event, start));
    expect(await findEventState(db, event, start)).toBe("in_progress");
    expect(
      await findEventState(db, event, new Date(start.getTime() + EVENT_PROCESSING_LEASE_MS + 1)),
    ).toBe("stale");
    await completeEvent(db, { ...event, leaseId }, start);
    expect(await findEventState(db, event, start)).toBe("done");
  });

  it("counts each account up to its daily limit and resets at midnight UTC", async () => {
    const db = testDb();
    const alice = await newAccount(db);
    const bob = await newAccount(db);
    const lateNight = new Date("2026-11-04T23:59:59.000Z");
    const consume = (accountId: string, at: Date) =>
      consumeDailyRelayQuota(db, { accountId, limit: 3 }, at);

    const results = [];
    for (let index = 0; index < 4; index++) {
      results.push(await consume(alice.accountId, new Date(lateNight.getTime() + index)));
    }
    expect(results).toEqual([true, true, true, false]);
    expect(await consume(bob.accountId, lateNight)).toBe(true);
    // Reset at midnight UTC even if fewer than 24 hours have passed since counting began.
    expect(await consume(alice.accountId, new Date("2026-11-05T00:00:00.000Z"))).toBe(true);
    expect(utcDayStart(new Date("2026-11-05T12:34:56.789Z"))).toEqual(
      new Date("2026-11-05T00:00:00.000Z"),
    );
    expect(await consumeDailyRelayQuota(db, { accountId: bob.accountId, limit: 0 })).toBe(false);
  });

  it("respects the limit under concurrent updates", async () => {
    const db = testDb();
    const alice = await newAccount(db);

    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        consumeDailyRelayQuota(db, { accountId: alice.accountId, limit: 3 }),
      ),
    );

    expect(results.filter(Boolean)).toHaveLength(3);
  });

  it("finds old rows in acceptance order without rescanning newer rows on other accounts", async () => {
    const before = new Date("2026-11-01T00:00:00.000Z");
    const [first, second] = [await newAccount(testDb()), await newAccount(testDb())].sort((a, b) =>
      a.accountId.localeCompare(b.accountId),
    );
    // Insert old rows first for the account sorted later in the index and new rows for the account
    // sorted first.
    const insert = (accountId: string, prefix: string, at: number, count: number) =>
      env.DB.prepare(`
        WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?4)
        INSERT INTO delivery_dedup (account_id, event_key, accepted_at, state, updated_at)
        SELECT ?1, ?2 || i, ?3, 'done', ?3 FROM n`)
        .bind(accountId, prefix, at, count)
        .run();
    await insert(second?.accountId ?? "", "old-", before.getTime() - 1, 300);
    await insert(first?.accountId ?? "", "new-", before.getTime() + 1, 2000);
    let rowsRead = 0;
    const counting = new Proxy(env.DB, {
      get(target, property, receiver) {
        if (property !== "prepare") {
          const value = Reflect.get(target, property, receiver);
          return typeof value === "function" ? value.bind(target) : value;
        }
        return (sql: string) => {
          const statement = target.prepare(sql);
          return {
            bind: (...values: unknown[]) => {
              const bound = statement.bind(...values);
              return {
                run: async () => {
                  const result = await bound.run();
                  rowsRead += result.meta.rows_read;
                  return result;
                },
              };
            },
          };
        };
      },
    }) as D1Database;

    expect(await deleteAcceptedEventsBefore(createDb(counting), before, 100)).toBe(100);

    // Finding 100 old rows should skip the 2,000 newer rows.
    expect(rowsRead).toBeLessThan(500);
  });

  it("deletes only old records", async () => {
    const db = testDb();
    const alice = await newAccount(db);
    const old = { accountId: alice.accountId, eventKey: "old" };
    const recent = { accountId: alice.accountId, eventKey: "new" };
    const oldLease = leaseOf(await beginEvent(db, old, new Date("2026-10-01T00:00:00.000Z")));
    await completeEvent(db, { ...old, leaseId: oldLease });
    const recentLease = leaseOf(await beginEvent(db, recent, new Date("2026-11-04T00:00:00.000Z")));
    await completeEvent(db, { ...recent, leaseId: recentLease });

    expect(
      await deleteAcceptedEventsBefore(db, new Date("2026-11-01T00:00:00.000Z")),
    ).toBeGreaterThanOrEqual(1);

    expect((await beginEvent(db, old)).kind).toBe("accepted");
    expect((await beginEvent(db, recent)).kind).toBe("done");
  });
});
