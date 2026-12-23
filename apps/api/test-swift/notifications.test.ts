import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PushGateway, PushOutcome } from "../src/notifications/push";
import { MAX_EVENT_AGE_MS } from "../src/routes/notifications";
import { loadDeviceTokenKeys, openDeviceToken } from "../src/security/device-token";
import { toBase64Url } from "../src/security/encoding";
import { topic, withDevice } from "./support/device";
import { expectSame } from "./support/recorded";
import {
  bearer,
  type Owner,
  observed,
  resetObserved,
  run,
  send,
  type Version,
  versions,
} from "./support/versions";

const event = (change: object = {}) => ({
  event_id: "event-1",
  type: "mention",
  route_id: "3b241101-e2bb-4255-8caf-4136c566a962",
  post_id: "1234567890123456789",
  occurred_at: new Date().toISOString(),
  ...change,
});
const relay = (version: Version, owner: Owner, body: unknown, bindings: object = {}) =>
  send(version, "POST", "/v1/notifications", {
    headers: { Authorization: `Bearer ${owner.enrolled.relay_secret}` },
    body,
    bindings,
  });

let logs: unknown[] = [];
let pushes: Parameters<PushGateway>[] = [];
let outcome: () => Promise<PushOutcome> = async () => ({ kind: "sent" });
beforeEach(() => {
  resetObserved();
  logs = [];
  pushes = [];
  outcome = async () => ({ kind: "sent" });
  for (const level of ["log", "info", "error"] as const)
    vi.spyOn(console, level).mockImplementation((value) => {
      const text = typeof value === "string" ? value : JSON.stringify(value);
      logs.push([level, text.replace(/"request_id":"[^"]+"/, '"request_id":""')]);
    });
  observed.push = async (...push) => {
    pushes.push(push);
    return outcome();
  };
});

/** Everything that a request to one version did, starting from the same rows in D1. */
async function observe(version: Version, owner: Owner, request: () => ReturnType<typeof send>) {
  const id = owner.enrolled.account_id;
  await run("DELETE FROM delivery_dedup WHERE account_id = ?1", id);
  await run("DELETE FROM relay_usage WHERE account_id = ?1", id);
  [logs, pushes, observed.steps] = [[], [], []];
  const response = await request();
  const rows = async (sql: string) => (await env.DB.prepare(sql).bind(id).all()).results;
  const midnight = Date.now() - (Date.now() % 86_400_000);
  const usage = await rows("SELECT window_start, count FROM relay_usage WHERE account_id = ?1");
  return {
    version,
    ...response,
    logs,
    steps: observed.steps,
    pushes: pushes.map(([target, notification]) => ({ target, notification })),
    dedup: await rows("SELECT event_key, state FROM delivery_dedup WHERE account_id = ?1"),
    usage: usage.map(({ window_start: start, count }) => ({
      sinceMidnight: Number(start) - midnight,
      count,
    })),
  };
}
type Seen = Omit<Awaited<ReturnType<typeof observe>>, "version">;
/** The values in what a request did that differ between runs. */
const randomIn = (owner: Owner, { pushes, dedup }: Pick<Seen, "pushes" | "dedup">) => {
  const [target] = pushes.map(({ target }) => target);
  return {
    account: owner.enrolled.account_id,
    credential: owner.enrolled.relay_credential_id,
    installation: owner.enrolled.installation_id,
    device: target?.deviceId,
    token: target?.apnsToken,
    ciphertext: target?.registrationCiphertext,
    fingerprint: target?.tokenFingerprint,
    eventKey: dedup.map((row) => String(row.event_key))[0] ?? pushes[0]?.notification.eventKey,
  };
};
/**
 * The snapshots hide random values, so check here that each push names the registered device, its token as
 * stored, and the key of the event.
 */
async function expectRegisteredTarget(owner: Owner, { pushes, dedup, text }: Seen) {
  const { account_id: accountId, installation_id: installationId } = owner.enrolled;
  const keys = await loadDeviceTokenKeys(env);
  const { event_id: eventId } = JSON.parse(text || "{}") as { event_id?: string };
  const message = ["twitter-studio/event-key/v1", accountId, eventId].join("\n");
  const signed = await crypto.subtle.sign(
    "HMAC",
    keys.fingerprintKey,
    new TextEncoder().encode(message),
  );
  const eventKey = toBase64Url(new Uint8Array(signed));
  if (eventId !== undefined) for (const row of dedup) expect(row.event_key).toBe(eventKey);
  const device = await env.DB.prepare("SELECT * FROM devices WHERE installation_id = ?1")
    .bind(installationId)
    .first<Record<string, string>>();
  for (const { target, notification } of pushes) {
    const stored = {
      ciphertext: device?.apns_token_ciphertext,
      fingerprint: device?.token_fingerprint,
      installationId,
      apnsEnvironment: device?.apns_environment,
      topic: device?.topic,
    };
    expect(target).toMatchObject({
      accountId,
      deviceId: device?.id,
      registrationCiphertext: stored.ciphertext,
      tokenFingerprint: stored.fingerprint,
      apnsToken: await openDeviceToken(keys, stored as Parameters<typeof openDeviceToken>[1]),
    });
    if (eventId !== undefined) expect(notification.eventKey).toBe(eventKey);
  }
}
async function compare(owner: Owner, request: (version: Version) => ReturnType<typeof send>) {
  const { version: _, ...ts } = await observe("typescript", owner, () => request("typescript"));
  const { version: __, ...swift } = await observe("swift", owner, () => request("swift"));
  await expectRegisteredTarget(owner, swift);
  expectSame(swift, ts, randomIn(owner, ts));
  // APNs receives the payload as text, so the order of its fields should match too.
  const payloads = ({ pushes }: typeof ts) =>
    JSON.stringify(pushes.map(({ notification }) => notification.payload));
  expectSame(payloads(swift), payloads(ts));
  return ts;
}

const preview = { author: "a_B9", excerpt: "text" };
const image = "https://pbs.twimg.com/profile_images/1/a_normal.jpg";
const follow = { type: "follow", post_id: undefined };
const dm = { type: "dm", post_id: undefined };
const message = { ...dm, event_id: `x2_${"A".repeat(43)}` };
const at = (offset: number) => new Date(Date.now() + offset).toISOString();
const day = new Date().toISOString().slice(0, 10);
const image512 = `https://pbs.twimg.com/profile_images/${"a".repeat(475)}`;

describe("POST /v1/notifications in Swift", () => {
  // Times near a limit are functions, because a slow run can take seconds to reach the test.
  it.each<[string, object | (() => object), number]>([
    ...["mention", "reply", "quote", "retweet", "like"].flatMap(
      (type): [string, object, number][] => [
        [type, { type }, 202],
        [`${type} with a preview`, { type, preview }, 202],
      ],
    ),
    ["a preview with a name", { preview: { ...preview, author_name: "名前 😀" } }, 202],
    ["a preview with an image", { preview: { ...preview, author_image: image } }, 202],
    ["a full preview", { preview: { ...preview, author_name: "n", author_image: image } }, 202],
    ["a follow", follow, 202],
    ["a follower", { ...follow, follower_username: "a" }, 202],
    ["a follower with a name", { ...follow, follower_username: "a", follower_name: "n" }, 202],
    ["a follower with an image", { ...follow, follower_username: "a", follower_image: image }, 202],
    [
      "a connection test",
      { ...follow, event_id: "pairing_test_3b241101-e2bb-4255-8caf-4136c566a962" },
      202,
    ],
    [
      "a connection test with a follower",
      {
        ...follow,
        event_id: "pairing_test_3b241101-e2bb-4255-8caf-4136c566a962",
        follower_username: "a",
        follower_name: "n",
      },
      202,
    ],
    [
      "a test ID with another UUID version",
      { ...follow, event_id: "pairing_test_3b241101-e2bb-1255-8caf-4136c566a962" },
      202,
    ],
    ["a direct message", dm, 202],
    ["an encrypted message", { ...message, dm_preview: "A".repeat(40) }, 202],
    ["the longest encrypted message", { ...message, dm_preview: "A".repeat(3400) }, 202],
    ["a long encrypted message", { ...message, dm_preview: "A".repeat(3401) }, 422],
    ["a short encrypted message", { ...message, dm_preview: "A".repeat(38) }, 422],
    ["39 characters of ciphertext", { ...message, dm_preview: "A".repeat(39) }, 202],
    ["a ciphertext with unused bits", { ...message, dm_preview: `${"A".repeat(38)}B` }, 422],
    ["a ciphertext of 41 characters", { ...message, dm_preview: "A".repeat(41) }, 422],
    ["a ciphertext with padding", { ...message, dm_preview: `${"A".repeat(39)}=` }, 422],
    ["a ciphertext for another event", { ...dm, dm_preview: "A".repeat(40) }, 422],
    ["a ciphertext in a mention", { event_id: message.event_id, dm_preview: "A".repeat(40) }, 422],
    ["a mention without a post", { post_id: undefined }, 422],
    ["a follow with a post", { type: "follow" }, 422],
    ["a preview of a follow", { ...follow, preview }, 422],
    ["a follower of a mention", { follower_username: "a" }, 422],
    ["a name without a follower", { ...follow, follower_name: "n" }, 422],
    ["an image without a follower", { ...follow, follower_image: image }, 422],
    ["a name in a mention", { follower_name: "n" }, 422],
    ["an unknown field", { title: "t" }, 422],
    ["an unknown preview field", { preview: { ...preview, url: "u" } }, 422],
    ["a null preview", { preview: null }, 422],
    ["a null post", { post_id: null }, 422],
    ["a number as the post", { post_id: 1 }, 422],
    ["a post of 20 digits", { post_id: "1".repeat(20) }, 422],
    ["a post with a leading zero", { post_id: "01" }, 422],
    ["an unknown type", { type: "test" }, 422],
    ["the longest event ID", { event_id: "a.:_-".padEnd(128, "Z") }, 202],
    ["a long event ID", { event_id: "a".repeat(129) }, 422],
    ["an empty event ID", { event_id: "" }, 422],
    ["a slash in the event ID", { event_id: "a/b" }, 422],
    ["a newline in the event ID", { event_id: "a\n" }, 422],
    ["a route that is no UUID", { route_id: "x" }, 422],
    ["an uppercase route", { route_id: "3B241101-E2BB-4255-8CAF-4136C566A962" }, 202],
    ["a missing route", { route_id: undefined }, 422],
    ["a long handle", { preview: { ...preview, author: "a".repeat(16) } }, 422],
    ["a handle with an @", { preview: { ...preview, author: "@a" } }, 422],
    ["now minus the maximum age", () => ({ occurred_at: at(-MAX_EVENT_AGE_MS + 5000) }), 202],
    ["too old an event", () => ({ occurred_at: at(-MAX_EVENT_AGE_MS - 5000) }), 422],
    ["a clock that is ahead", () => ({ occurred_at: at(295_000) }), 202],
    ["a time in the future", () => ({ occurred_at: at(305_000) }), 422],
    ["the first year", { occurred_at: "0000-01-01T00:00:00Z" }, 422],
    ["a day that does not exist", { occurred_at: "2026-02-29T00:00:00Z" }, 422],
    ["a time without seconds", { occurred_at: `${day}T00:00Z` }, 422],
    ["a time with an offset", { occurred_at: `${day}T00:00:00+00:00` }, 422],
    ["a lowercase time", { occurred_at: `${day}t00:00:00z` }, 422],
    ["an empty fraction", { occurred_at: `${day}T00:00:00.Z` }, 422],
    ["a time as a number", { occurred_at: 1 }, 422],
    ["the longest image URL", { preview: { ...preview, author_image: image512 } }, 202],
    ["a long image URL", { preview: { ...preview, author_image: `${image512}a` } }, 422],
  ])("treats %s like the TypeScript version", async (_, change, status) => {
    const { owner, token } = await withDevice();
    const body = event(typeof change === "function" ? change() : change);

    const seen = await compare(owner, (version) => relay(version, owner, body));

    expect(seen.status).toBe(status);
    expect(seen.pushes).toHaveLength(status === 202 ? 1 : 0);
    if (status === 202) expect(seen.pushes[0]?.target.apnsToken).toBe(token);
  });

  const texts = [
    ...["", " ", " a", "a ", "\u3000a", "a\uFEFF", "a\u00A0", "\u0085a", "a\u200B", "\u180Ea"],
    ...["a\u0000b", "a\u001Fb", "a\u007Fb", "a\u009Fb", "a\tb", "a\nb", "a\u2028b", "a\u2029b"],
    ...["a\u061Cb", "a\u200Eb", "a\u200Fb", "a\u202Ab", "a\u202Eb", "a\u2066b", "a\u2069b"],
    ...[
      "a\u2065b",
      "a\u206Ab",
      "a\u200Db",
      "👨‍👩‍👧",
      "é",
      "e\u0301",
      "\u0301a",
      '"\\/',
      "<b>&amp;",
    ],
    ...["a\uD800b", "\uDC00", "\uFFFF", "\u{E0001}", "x".repeat(100), "x".repeat(101)],
    ...["😀".repeat(100), "😀".repeat(101), "x".repeat(280), "x".repeat(281), "字".repeat(280)],
  ];
  it("treats the same texts as safe to display", async () => {
    const { owner } = await withDevice();
    for (const text of texts) {
      for (const field of ["excerpt", "author_name"]) {
        const body = event({ preview: { ...preview, [field]: text } });
        await compare(owner, (version) => relay(version, owner, body));
      }
    }
  });

  it("accepts the same image URLs", async () => {
    const { owner } = await withDevice();
    const host = "https://pbs.twimg.com";
    const urls = [
      ...["", "x", `${host}/profile_images/`, `${host}/profile_images`, `${host}/media/a.jpg`],
      ...[`${image}?`, `${image}#`, `${image}?a`, `${image} `, `${image}\n`, ` ${image}`],
      ...[image.replace("https", "http"), image.replace("https", "HTTPS")],
      ...["pbs.twimg.com:443", "pbs.twimg.com:8443", "a@pbs.twimg.com", "PBS.twimg.com"].map(
        (name) => image.replace("pbs.twimg.com", name),
      ),
      ...["pbs.twimg.com.example.com", "pbs.twimg.com."].map((name) =>
        image.replace("pbs.twimg.com", name),
      ),
      ...[
        "../media/a",
        "a/../b",
        "./a",
        "a%20b",
        "a b",
        "a%2F..%2Fb",
        "%2e%2e/a",
        "字",
        "a\\b",
      ].map((path) => `${host}/profile_images/${path}`),
      ...['a"b', "a<b", "a|b", "a'b", "a//b"].map((path) => `${host}/profile_images/${path}`),
    ];
    for (const author_image of urls) {
      const body = event({ preview: { ...preview, author_image } });
      await compare(owner, (version) => relay(version, owner, body));
    }
  });

  it.each<[PushOutcome, number]>([
    [{ kind: "sent" }, 202],
    [{ kind: "queued" }, 202],
    [{ kind: "failed" }, 202],
    [{ kind: "not_configured" }, 202],
  ])("reports the outcome %j like the TypeScript version", async (result, status) => {
    const { owner } = await withDevice();
    outcome = async () => result;
    expect((await compare(owner, (version) => relay(version, owner, event()))).status).toBe(status);
  });

  it("hides why a delivery failed and lets a retry through", async () => {
    const { owner, token } = await withDevice();
    outcome = async () => {
      throw new Error(token);
    };
    const seen = await compare(owner, (version) => relay(version, owner, event()));
    expect(seen).toMatchObject({ status: 503, headers: { "retry-after": "60" }, dedup: [] });
    expect(JSON.stringify([seen.logs, seen.text])).not.toContain(token);
  });

  it.each(versions)("disables only the registration that APNs refused, in %s", async (version) => {
    const { owner, deviceId } = await withDevice();
    const [state, set] = [
      async () =>
        (
          await env.DB.prepare("SELECT state FROM devices WHERE id = ?1")
            .bind(deviceId)
            .first<{ state: string }>()
        )?.state,
      (sql: string) => run(`UPDATE devices SET ${sql} WHERE id = ?1`, deviceId),
    ];
    const original = await env.DB.prepare("SELECT * FROM devices WHERE id = ?1")
      .bind(deviceId)
      .first<Record<string, string>>();
    let count = 0;
    const refuse = async (change: string, invalidatedBefore = Date.now() + 1000) => {
      outcome = async () => {
        await set(change);
        return { kind: "invalid_token", invalidatedBefore };
      };
      count += 1;
      const body = event({ event_id: `refused-${count}` });
      expect((await relay(version, owner, body)).status).toBe(202);
      const after = await state();
      await run(
        `UPDATE devices SET state = 'active', token_fingerprint = ?2, apns_token_ciphertext = ?3,
           apns_environment = 'sandbox', topic = ?4 WHERE id = ?1`,
        deviceId,
        original?.token_fingerprint,
        original?.apns_token_ciphertext,
        topic,
      );
      return after;
    };

    expect(await refuse("updated_at = 1")).toBe("invalidated");
    expect(await refuse("updated_at = 100", 100)).toBe("invalidated");
    expect(await refuse("updated_at = 100", 99)).toBe("active");
    expect(await refuse("token_fingerprint = 'f1.other'")).toBe("active");
    expect(await refuse("apns_token_ciphertext = 'v1.other'")).toBe("active");
    expect(await refuse("apns_environment = 'production'")).toBe("active");
    expect(await refuse("topic = 'other'")).toBe("active");
    expect(await refuse("state = 'disabled_by_user'")).toBe("disabled_by_user");
  });

  it.each([
    ["an unverified device", "UPDATE devices SET verified_at = NULL WHERE installation_id = ?1"],
    ["a paused device", "UPDATE devices SET state = 'disabled_by_user' WHERE installation_id = ?1"],
    ["another topic", "UPDATE devices SET topic = 'other' WHERE installation_id = ?1"],
    ["no device", "DELETE FROM devices WHERE installation_id = ?1"],
  ])("accepts an event for %s without a record", async (_, sql) => {
    const { owner } = await withDevice();
    await run(sql, owner.enrolled.installation_id);
    const seen = await compare(owner, (version) => relay(version, owner, event()));
    expect(seen).toMatchObject({ status: 202, pushes: [], dedup: [], usage: [] });
  });

  it.each([
    ["another key", "v1.other.AAAAAAAAAAAAAAAA.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"],
    ["another version", "v2.test-1.AAAAAAAAAAAAAAAA.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"],
    ["a short nonce", "v1.test-1.AAAA.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"],
    ["no ciphertext", "v1.test-1.AAAAAAAAAAAAAAAA.AAAAAAAAAAAAAAAAAAAAAA"],
    ["a wrong tag", "v1.test-1.AAAAAAAAAAAAAAAA.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"],
    ["too few parts", "v1.test-1.AAAA"],
    ["too many parts", "v1.test-1.AAAAAAAAAAAAAAAA.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA.A"],
  ])("skips a stored token with %s", async (_, ciphertext) => {
    const { owner, deviceId } = await withDevice();
    await run("UPDATE devices SET apns_token_ciphertext = ?2 WHERE id = ?1", deviceId, ciphertext);
    const seen = await compare(owner, (version) => relay(version, owner, event()));
    expect(seen).toMatchObject({ status: 202, pushes: [] });
    expect(JSON.stringify(seen.logs)).toContain("unreadable");
  });

  it("skips a token copied from another device or with another fingerprint", async () => {
    const [{ owner, deviceId }, other] = [await withDevice(), await withDevice()];
    await run("UPDATE devices SET token_fingerprint = 'f1.x' WHERE id = ?1", deviceId);
    expect((await compare(owner, (v) => relay(v, owner, event()))).pushes).toEqual([]);
    await run(
      `UPDATE devices SET (apns_token_ciphertext, token_fingerprint) =
         (SELECT apns_token_ciphertext, 'f1.y' FROM devices WHERE id = ?2) WHERE id = ?1`,
      deviceId,
      other.deviceId,
    );
    expect((await compare(owner, (v) => relay(v, owner, event()))).pushes).toEqual([]);
  });

  it("answers retries across versions by the same record", async () => {
    for (const [first, second] of [versions, [...versions].reverse()] as Version[][]) {
      const { owner } = await withDevice();
      const statuses = [];
      for (const version of [first, second, first] as Version[])
        statuses.push(JSON.parse((await relay(version, owner, event())).text).status);
      expect(statuses).toEqual(["accepted", "duplicate", "duplicate"]);
      expect(pushes).toHaveLength(1);
      pushes = [];
    }
  });

  it.each(versions)("handles each state of the record in %s", async (version) => {
    const { owner } = await withDevice();
    const account = owner.enrolled.account_id;
    const record = () =>
      env.DB.prepare("SELECT * FROM delivery_dedup WHERE account_id = ?1")
        .bind(account)
        .first<{ state: string; lease_id: string; updated_at: number; accepted_at: number }>();
    const usage = async () =>
      (
        await env.DB.prepare("SELECT count FROM relay_usage WHERE account_id = ?1")
          .bind(account)
          .first<{ count: number }>()
      )?.count;
    expect((await relay(version, owner, event())).status).toBe(202);
    const completed = await record();
    expect(completed?.state).toBe("done");
    expect(Math.abs((completed?.accepted_at ?? 0) - Date.now())).toBeLessThan(10_000);
    const set = (updated: number) =>
      run(
        "UPDATE delivery_dedup SET state = 'processing', lease_id = 'old', accepted_at = 7, updated_at = ?2 WHERE account_id = ?1",
        account,
        updated,
      );

    await set(Date.now() - 115_000);
    expect(await relay(version, owner, event())).toMatchObject({
      status: 409,
      headers: { "retry-after": "30" },
    });
    expect((await record())?.lease_id).toBe("old");

    // A stalled record counts as accepted before, keeps its first time, and gets a new lease.
    await set(Date.now() - 125_000);
    let during: Awaited<ReturnType<typeof record>> = null;
    outcome = async () => {
      during = await record();
      return { kind: "sent" };
    };
    expect((await relay(version, owner, event())).status).toBe(202);
    expect(during).toMatchObject({ state: "processing", accepted_at: 7 });
    expect((during as unknown as { lease_id: string }).lease_id).not.toBe("old");
    expect(await usage()).toBe(1);

    // Another request took over during the delivery. Its record must survive success and failure.
    for (const fails of [false, true]) {
      await run("DELETE FROM delivery_dedup WHERE account_id = ?1", account);
      outcome = async () => {
        await run("UPDATE delivery_dedup SET lease_id = 'new' WHERE account_id = ?1", account);
        if (fails) throw new Error("failed");
        return { kind: "sent" };
      };
      expect((await relay(version, owner, event())).status).toBe(fails ? 503 : 202);
      expect(await record()).toMatchObject({ state: "processing", lease_id: "new" });
    }
    expect(JSON.stringify(logs)).toContain("relay_lease_lost");
  });

  it.each(versions)("lets one of several concurrent requests deliver in %s", async (version) => {
    const { owner } = await withDevice();
    const account = owner.enrolled.account_id;
    /** Changes the record after a request has read it and before it accepts the event. */
    const racing = (change: () => Promise<unknown>) => ({
      DB: {
        batch: env.DB.batch.bind(env.DB),
        prepare(sql: string) {
          const statement = env.DB.prepare(sql);
          if (!sql.includes("INSERT INTO delivery_dedup")) return statement;
          return {
            bind(...values: unknown[]) {
              const bound = statement.bind(...values);
              return {
                all: () => change().then(() => bound.all()),
                first: () => change().then(() => bound.first()),
              };
            },
          };
        },
      },
    });
    const set = (state: string, updated: number) =>
      run(
        `INSERT OR REPLACE INTO delivery_dedup
           SELECT account_id, event_key, 7, ?2, ?3, 'other' FROM delivery_dedup WHERE account_id = ?1`,
        account,
        state,
        updated,
      );
    await relay(version, owner, event());
    pushes = [];
    const stalled = Date.now() - 125_000;

    for (const [state, updated, status, text] of [
      ["done", stalled, 202, "duplicate"],
      ["done", Date.now(), 202, "duplicate"],
      ["processing", Date.now(), 409, undefined],
    ] as const) {
      await set("processing", stalled);
      const response = await relay(
        version,
        owner,
        event(),
        racing(() => set(state, updated)),
      );
      expect(response.status).toBe(status);
      expect(JSON.parse(response.text).status).toBe(text ?? status);
    }
    expect(pushes).toHaveLength(0);

    await run("DELETE FROM delivery_dedup WHERE account_id = ?1", account);
    outcome = async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      return { kind: "sent" };
    };
    const statuses = await Promise.all(
      [1, 2, 3, 4].map(async () => (await relay(version, owner, event())).status),
    );
    expect(statuses.sort()).toEqual([202, 409, 409, 409]);
    expect(pushes).toHaveLength(1);
  });

  it.each(versions)("ends a delivery well before its lease in %s", async (version) => {
    const { owner } = await withDevice();
    const timeout = vi.spyOn(AbortSignal, "timeout");
    try {
      expect((await relay(version, owner, event())).status).toBe(202);
      const [limit] = timeout.mock.calls.at(-1) ?? [];
      // After two minutes another request may take over and deliver the event again.
      expect(limit).toBeGreaterThan(50_000);
      expect(limit).toBeLessThanOrEqual(60_000);
      expect(pushes[0]?.[2].signal).toBe(timeout.mock.results.at(-1)?.value);

      await send(version, "POST", "/v1/notifications/test", { headers: bearer(owner) });
      expect(timeout.mock.calls.at(-1)).toEqual([10_000]);
      expect(pushes[1]?.[2].signal).toBe(timeout.mock.results.at(-1)?.value);
    } finally {
      timeout.mockRestore();
    }
  });

  it.each(versions)("limits an account to 1,000 events a day in %s", async (version) => {
    const [{ owner }, other] = [await withDevice(), await withDevice()];
    const midnight = Date.now() - (Date.now() % 86_400_000);
    const set = (start: number, count: number) =>
      run(
        "INSERT OR REPLACE INTO relay_usage (account_id, window_start, count) VALUES (?1, ?2, ?3)",
        owner.enrolled.account_id,
        start,
        count,
      );
    let index = 0;
    const accept = async (target = owner) => {
      index += 1;
      return relay(version, target, event({ event_id: `quota-${index}` }));
    };

    await set(midnight, 999);
    expect((await accept()).status).toBe(202);
    const limited = await accept();
    expect(limited.status).toBe(429);
    const wait = Number((limited.headers as Record<string, string>)["retry-after"]);
    expect(Math.abs(wait * 1000 - (midnight + 86_400_000 - Date.now()))).toBeLessThan(3000);
    expect((await accept(other.owner)).status).toBe(202);
    await set(midnight - 86_400_000, 1000);
    expect((await accept()).status).toBe(202);
    const row = await env.DB.prepare("SELECT * FROM relay_usage WHERE account_id = ?1")
      .bind(owner.enrolled.account_id)
      .first();
    expect(row).toMatchObject({ window_start: midnight, count: 1 });
  });

  it("applies the switch after the shape of the body and before the rest", async () => {
    const { owner } = await withDevice();
    const paused = { PUBLIC_TRIAL: "x" };
    for (const [body, status] of [
      [event(), 503],
      [event({ type: "follow" }), 503],
      [event({ type: "x" }), 422],
    ] as const) {
      const seen = await compare(owner, (version) => relay(version, owner, body, paused));
      expect(seen.status).toBe(status);
    }
  });

  it.each([{ DEVICE_TOKEN_KEYS: "{" }, { DEVICE_TOKEN_FINGERPRINT_KEY: "" }, { DB: undefined }])(
    "answers an event with the settings %j like the TypeScript version",
    async (bindings) => {
      const { owner } = await withDevice();
      await compare(owner, (version) => relay(version, owner, event(), bindings));
    },
  );
});

describe("Relay credentials in Swift", () => {
  it.each<[string, string, number]>([
    ["a valid credential", "SELECT ?1", 202],
    [
      "a revoked credential",
      "UPDATE relay_credentials SET revoked_at = 1 WHERE account_id = ?1",
      401,
    ],
    [
      "an expired credential",
      "UPDATE relay_credentials SET expires_at = 1 WHERE account_id = ?1",
      401,
    ],
    [
      "a credential that will expire",
      `UPDATE relay_credentials SET expires_at = ${Date.now() + 3_600_000} WHERE account_id = ?1`,
      202,
    ],
    [
      "a disabled account",
      "UPDATE notification_accounts SET state = 'disabled' WHERE id = ?1",
      401,
    ],
    [
      "a revoked installation",
      "UPDATE installations SET revoked_at = 1 WHERE account_id = ?1",
      401,
    ],
  ])("treats %s like the TypeScript version", async (_, sql, status) => {
    const { owner } = await withDevice();
    await run(sql, owner.enrolled.account_id);
    const seen = await compare(owner, (version) => relay(version, owner, event()));
    expect(seen.status).toBe(status);
    // The account's own limit applies only after the credential is valid.
    expect(seen.steps).toHaveLength(status === 202 ? 2 : 1);
  });

  it.each([
    undefined,
    `Bearer tss_${"A".repeat(43)}`,
    `Bearer tsr_${"A".repeat(43)}`,
    `Bearer tsr_${"A".repeat(42)}`,
    `bearer tsr_${"A".repeat(43)}`,
  ])("refuses %s before reading the body", async (authorization) => {
    const headers = authorization === undefined ? {} : { Authorization: authorization };
    const [ts, swift] = [
      await send("typescript", "POST", "/v1/notifications", { headers }),
      await send("swift", "POST", "/v1/notifications", { headers }),
    ];
    expect(ts.status).toBe(401);
    expectSame(swift, ts);
  });

  it.each(versions)("records the last use once an hour in %s", async (version) => {
    const [{ owner }, other] = [await withDevice(), await withDevice()];
    const used = async (target = owner) =>
      (
        await env.DB.prepare("SELECT last_used_at FROM relay_credentials WHERE account_id = ?1")
          .bind(target.enrolled.account_id)
          .first<{ last_used_at: number | null }>()
      )?.last_used_at;
    const useAfter = async (last: number | null) => {
      await run(
        "UPDATE relay_credentials SET last_used_at = ?2 WHERE account_id = ?1",
        owner.enrolled.account_id,
        last,
      );
      await relay(version, owner, event());
      await vi.waitFor(async () => expect(await used()).not.toBeNull());
      return used();
    };
    const minute = 60_000;

    expect(Math.abs(((await useAfter(null)) ?? 0) - Date.now())).toBeLessThan(10_000);
    const recent = Date.now() - 59 * minute;
    expect(await useAfter(recent)).toBe(recent);
    const old = Date.now() - 61 * minute;
    await vi.waitFor(async () => expect(await useAfter(old)).toBeGreaterThan(old));
    expect(await used(other.owner)).toBeNull();
  });
});

describe("POST /v1/notifications/test in Swift", () => {
  const test = (version: Version, owner: Owner, bindings: object = {}) =>
    send(version, "POST", "/v1/notifications/test", { headers: bearer(owner), bindings });

  it.each<[string, () => Promise<PushOutcome>, number]>([
    ["a sent push", async () => ({ kind: "sent" }), 200],
    ["a queued push", async () => ({ kind: "queued" }), 200],
    ["a failed push", async () => ({ kind: "failed" }), 503],
    ["no configuration", async () => ({ kind: "not_configured" }), 503],
    ["an error", () => Promise.reject(new Error("secret")), 503],
  ])("reports %s like the TypeScript version", async (_, result, status) => {
    const device = await withDevice();
    const { owner } = device;
    outcome = result;
    const [ts, swift] = [
      await observe("typescript", owner, () => test("typescript", owner)),
      await observe("swift", owner, () => test("swift", owner)),
    ].map(({ version: _, pushes, ...rest }) => ({
      ...rest,
      random: randomIn(owner, { pushes, dedup: [] }),
      // The key belongs to a random event.
      pushes: pushes.map(({ target, notification }) => ({
        target,
        payload: notification.payload,
        key: notification.eventKey.length,
      })),
    }));
    expect(ts?.status).toBe(status);
    if (swift) await expectRegisteredTarget(owner, { ...swift, pushes: [] });
    for (const { target } of swift?.pushes ?? [])
      expect(target).toMatchObject({
        accountId: owner.enrolled.account_id,
        deviceId: device.deviceId,
        apnsToken: device.token,
        tokenFingerprint: device.fingerprint,
      });
    const { random, ...recorded } = ts ?? {};
    expectSame({ ...swift, random: undefined }, { ...recorded, random: undefined }, random);
    expect(swift?.pushes).toHaveLength(1);
  });

  it.each(versions)("disables a refused device in %s", async (version) => {
    const { owner, deviceId } = await withDevice();
    outcome = async () => ({ kind: "invalid_token", invalidatedBefore: Date.now() + 1000 });
    expect((await test(version, owner)).status).toBe(503);
    const row = await env.DB.prepare("SELECT state FROM devices WHERE id = ?1")
      .bind(deviceId)
      .first();
    expect(row).toEqual({ state: "invalidated" });
    expect((await test(version, owner)).status).toBe(409);
  });

  it("answers an unreadable token, a paused delivery, and a limit like the TypeScript version", async () => {
    const { owner, deviceId } = await withDevice();
    const limited = { INSTALLATION_RATE_LIMITER: { limit: async () => ({ success: false }) } };
    for (const [bindings, status] of [
      [{ PUBLIC_TRIAL: "x" }, 503],
      [limited, 429],
    ] as const)
      expect((await compare(owner, (version) => test(version, owner, bindings))).status).toBe(
        status,
      );
    await run("UPDATE devices SET apns_token_ciphertext = 'v1.x' WHERE id = ?1", deviceId);
    expect((await compare(owner, (version) => test(version, owner))).status).toBe(500);
  });
});
