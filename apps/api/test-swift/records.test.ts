import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DeviceVerificationPush } from "../src/devices/verification";
import type { PushGateway } from "../src/notifications/push";
import { deviceMessage, enrollmentMessage } from "../src/security/installation-key";
import { enrollNewDevice, INVITE } from "../test/helpers/api";
import { newDeviceKey } from "../test/helpers/device-key";
import { topic, withDevice } from "./support/device";
import {
  bearer,
  challengeFor,
  type Owner,
  observed,
  resetObserved,
  run,
  send,
  type Version,
  versions,
} from "./support/versions";

// What the rows in D1 allow and refuse, seen through HTTP.

type Row = Record<string, string | number | null>;
const newToken = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
type Input = {
  token?: string;
  enabled?: boolean;
  /** The installation in the path and the signed message, if not the caller's own. */
  id?: string;
};

async function register(version: Version, owner: Owner, input: Input = {}, bindings: object = {}) {
  const { token = newToken(), enabled, id = owner.enrolled.installation_id } = input;
  const challenge = await challengeFor("device");
  const device = { apnsEnvironment: "sandbox", topic, apnsToken: token, enabled };
  const body = {
    apns_token: token,
    apns_environment: "sandbox",
    topic,
    enabled,
    challenge,
    signature: await owner.device.sign(deviceMessage(challenge, id, device)),
  };
  return send(version, "PUT", `/v1/devices/${id}`, { headers: bearer(owner), body, bindings });
}
const confirm = (version: Version, owner: Owner, code: string | undefined) =>
  send(version, "POST", `/v1/devices/${owner.enrolled.installation_id}/verification`, {
    headers: bearer(owner),
    body: { code: code ?? "" },
  });
const pause = (version: Version, owner: Owner) =>
  send(version, "DELETE", `/v1/devices/${owner.enrolled.installation_id}`, {
    headers: bearer(owner),
  });
const row = (owner: Owner) =>
  env.DB.prepare("SELECT * FROM devices WHERE installation_id = ?1")
    .bind(owner.enrolled.installation_id)
    .first<Row>();
const codeRow = async (owner: Owner) =>
  env.DB.prepare("SELECT * FROM device_verifications WHERE device_id = ?1")
    .bind((await row(owner))?.id ?? "")
    .first<Row>();

let events = 0;
/** Sends an event that no test has sent before. */
function relay(version: Version, owner: Owner, bindings: object = {}) {
  events += 1;
  return send(version, "POST", "/v1/notifications", {
    headers: { Authorization: `Bearer ${owner.enrolled.relay_secret}` },
    body: {
      event_id: `records-${events}`,
      type: "mention",
      route_id: "3b241101-e2bb-4255-8caf-4136c566a962",
      post_id: "1234567890123456789",
      occurred_at: new Date().toISOString(),
    },
    bindings,
  });
}

/** Stops the clock, so that a row can expire at exactly the time of a request. */
async function pinned(test: (now: number) => Promise<void>) {
  const now = Date.now();
  vi.useFakeTimers({ toFake: ["Date"], now });
  try {
    await test(now);
  } finally {
    vi.useRealTimers();
  }
}

/** D1 that reports each statement after it ran. */
function reporting(after: (sql: string) => void) {
  const prepare = (sql: string, values: unknown[] = []) => {
    const bound = () => env.DB.prepare(sql).bind(...values);
    const reported =
      <Result>(query: () => Promise<Result>) =>
      async () => {
        const result = await query();
        after(sql);
        return result;
      };
    return {
      sql,
      values,
      bind: (...next: unknown[]) => prepare(sql, next),
      all: reported(() => bound().all()),
      run: reported(() => bound().run()),
      first: reported(() => bound().first()),
      raw: reported(() => bound().raw()),
    };
  };
  const batch = (statements: { sql: string; values: unknown[] }[]) =>
    env.DB.batch(statements.map(({ sql, values }) => env.DB.prepare(sql).bind(...values)));
  return { prepare, batch };
}

let codes: DeviceVerificationPush[] = [];
let pushes: Parameters<PushGateway>[] = [];
beforeEach(() => {
  resetObserved();
  codes = [];
  pushes = [];
  observed.sendCode = async (push) => {
    codes.push(push);
    return true;
  };
  observed.push = async (...push) => {
    pushes.push(push);
    return { kind: "sent" };
  };
});

describe.each(versions)("Device rows in %s", (version) => {
  it("leaves a paused, unverified device alone when another account registers its token", async () => {
    const [owner, other] = [await enrollNewDevice(), await enrollNewDevice()];
    const token = newToken();
    expect((await register(version, owner, { token, enabled: false })).status).toBe(200);
    const before = await row(owner);
    expect(before).toMatchObject({ state: "disabled_by_user", verified_at: null });

    expect((await register(version, other, { token })).status).toBe(200);

    expect(await row(owner)).toEqual(before);
    expect(await row(other)).toMatchObject({
      state: "active",
      token_fingerprint: before?.token_fingerprint,
    });
    expect((await row(other))?.id).not.toBe(before?.id);
  });

  it("refuses another account that resumes a paused device", async () => {
    const [owner, other] = [await enrollNewDevice(), await enrollNewDevice()];
    const token = newToken();
    await register(version, owner, { token });
    expect((await confirm(version, owner, codes[0]?.code)).status).toBe(200);
    expect((await pause(version, owner)).status).toBe(204);
    const before = await row(owner);
    expect(before).toMatchObject({ state: "disabled_by_user" });

    const id = owner.enrolled.installation_id;
    const response = await register(version, other, { token, enabled: true, id });

    expect(response.status).toBe(404);
    expect(await row(owner)).toEqual(before);
    expect(await row(other)).toBeNull();
    expect((await relay(version, owner)).status).toBe(202);
    expect(pushes).toEqual([]);
  });

  it("accepts only the newest code of a token that registered twice", async () => {
    const owner = await enrollNewDevice();
    const token = newToken();
    await register(version, owner, { token });
    await register(version, owner, { token });
    expect(codes).toHaveLength(2);
    expect(codes[1]?.code).not.toBe(codes[0]?.code);

    expect((await confirm(version, owner, codes[0]?.code)).status).toBe(422);
    expect((await row(owner))?.verified_at).toBeNull();
    expect((await confirm(version, owner, codes[1]?.code)).status).toBe(200);
    expect((await row(owner))?.verified_at).not.toBeNull();
  });

  it("keeps the device of an installation and withholds delivery after its token changed", async () => {
    const owner = await enrollNewDevice();
    const [token, next] = [newToken(), newToken()];
    const first = JSON.parse((await register(version, owner, { token })).text);
    await confirm(version, owner, codes[0]?.code);
    await relay(version, owner);
    expect(pushes.map(([target]) => target.apnsToken)).toEqual([token]);

    const same = JSON.parse((await register(version, owner, { token })).text);
    expect(same).toMatchObject({ device_id: first.device_id, verified: true });
    expect((await row(owner))?.id).toBe(first.device_id);
    const changed = JSON.parse((await register(version, owner, { token: next })).text);
    expect(changed).toMatchObject({ device_id: first.device_id, verified: false });
    expect((await row(owner))?.id).toBe(first.device_id);
    const count = await env.DB.prepare(
      "SELECT count(*) AS n FROM devices WHERE installation_id = ?1",
    )
      .bind(owner.enrolled.installation_id)
      .first<{ n: number }>();
    expect(count?.n).toBe(1);

    expect((await relay(version, owner)).status).toBe(202);
    expect(pushes).toHaveLength(1);
    expect((await confirm(version, owner, codes.at(-1)?.code)).status).toBe(200);
    await relay(version, owner);
    expect(pushes.map(([target]) => target.apnsToken)).toEqual([token, next]);
  });

  it("stores a token that two accounts register at once and delivers to neither", async () => {
    const [first, second] = [await enrollNewDevice(), await enrollNewDevice()];
    const token = newToken();

    const responses = await Promise.all([
      register(version, first, { token }),
      register(version, second, { token }),
    ]);

    expect(responses.map(({ status }) => status)).toEqual([200, 200]);
    const rows = [await row(first), await row(second)];
    expect(rows[0]).toMatchObject({ state: "active", verified_at: null });
    expect(rows[1]).toMatchObject({ state: "active", verified_at: null });
    expect(rows[1]?.token_fingerprint).toBe(rows[0]?.token_fingerprint);
    for (const owner of [first, second]) expect((await relay(version, owner)).status).toBe(202);
    expect(pushes).toEqual([]);
  });

  it.each([
    [
      "environment",
      "UPDATE devices SET apns_environment = 'production' WHERE installation_id = ?1",
    ],
    ["topic", "UPDATE devices SET topic = 'other.topic' WHERE installation_id = ?1"],
  ])("sends no code if the %s changes before the code is stored", async (_, sql) => {
    const owner = await enrollNewDevice();
    let changes = 0;
    // The token limiter runs between the check and the write.
    const bindings = {
      TOKEN_RATE_LIMITER: {
        limit: async () => {
          changes += (await run(sql, owner.enrolled.installation_id)).meta.changes;
          return { success: true };
        },
      },
    };

    const response = await register(version, owner, {}, bindings);

    expect(changes).toBe(1);
    expect(response.status).toBe(200);
    expect(JSON.parse(response.text).verification_sent).toBe(false);
    expect(codes).toEqual([]);
    expect(await codeRow(owner)).toBeNull();
  });
});

describe.each(versions)("Relay credentials and quotas in %s", (version) => {
  it("refuses the credential of a deleted account whose rows are left", async () => {
    const owner = await enrollNewDevice();
    const account = owner.enrolled.account_id;
    expect((await relay(version, owner)).status).toBe(202);
    await run(
      "UPDATE notification_accounts SET state = 'deleted', deleted_at = 5 WHERE id = ?1",
      account,
    );

    expect((await relay(version, owner)).status).toBe(401);
    const left = await env.DB.prepare(
      "SELECT revoked_at, expires_at FROM relay_credentials WHERE account_id = ?1",
    )
      .bind(account)
      .all();
    expect(left.results).toEqual([{ revoked_at: null, expires_at: null }]);
  });

  it("accepts exactly the rest of the daily quota from concurrent requests", async () => {
    const [{ owner }, other] = [await withDevice(), await withDevice()];
    const usage = async (target: Owner) =>
      env.DB.prepare("SELECT window_start, count FROM relay_usage WHERE account_id = ?1")
        .bind(target.enrolled.account_id)
        .first();
    expect((await relay(version, other.owner)).status).toBe(202);
    const midnight = Date.now() - (Date.now() % 86_400_000);
    await run(
      "INSERT OR REPLACE INTO relay_usage (account_id, window_start, count) VALUES (?1, ?2, 997)",
      owner.enrolled.account_id,
      midnight,
    );
    pushes = [];

    const responses = await Promise.all(Array.from({ length: 10 }, () => relay(version, owner)));

    expect(responses.map(({ status }) => status).sort()).toEqual([
      ...[202, 202, 202],
      ...[429, 429, 429, 429, 429, 429, 429],
    ]);
    expect(await usage(owner)).toEqual({ window_start: midnight, count: 1000 });
    expect(pushes).toHaveLength(3);
    expect(await usage(other.owner)).toEqual({ window_start: midnight, count: 1 });
    expect((await relay(version, other.owner)).status).toBe(202);
  });
});

describe.each(versions)("Times at their limit in %s", (version) => {
  it("refuses a relay credential from the millisecond at which it expires", async () => {
    const owner = await enrollNewDevice();
    const expire = (at: number) =>
      run(
        "UPDATE relay_credentials SET expires_at = ?2 WHERE account_id = ?1",
        owner.enrolled.account_id,
        at,
      );
    await pinned(async (now) => {
      await expire(now);
      expect((await relay(version, owner)).status).toBe(401);
      await expire(now + 1);
      expect((await relay(version, owner)).status).toBe(202);
    });
  });

  it("refuses a session from the millisecond at which it expires", async () => {
    const owner = await enrollNewDevice();
    const expire = (at: number) =>
      run(
        "UPDATE sessions SET expires_at = ?2 WHERE account_id = ?1",
        owner.enrolled.account_id,
        at,
      );
    const settings = () => send(version, "GET", "/v1/settings", { headers: bearer(owner) });
    await pinned(async (now) => {
      await expire(now);
      expect((await settings()).status).toBe(401);
      await expire(now + 1);
      expect((await settings()).status).toBe(200);
    });
  });

  it("takes over an event only after its lease of two minutes", async () => {
    const { owner } = await withDevice();
    const account = owner.enrolled.account_id;
    const record = () =>
      env.DB.prepare("SELECT state, lease_id FROM delivery_dedup WHERE account_id = ?1")
        .bind(account)
        .first<{ state: string; lease_id: string }>();
    await pinned(async (now) => {
      // The same event each time.
      const body = {
        event_id: `lease-${crypto.randomUUID()}`,
        type: "follow",
        route_id: "3b241101-e2bb-4255-8caf-4136c566a962",
        occurred_at: new Date(now).toISOString(),
      };
      const sendEvent = () =>
        send(version, "POST", "/v1/notifications", {
          headers: { Authorization: `Bearer ${owner.enrolled.relay_secret}` },
          body,
        });
      const stall = (updated: number) =>
        run(
          "UPDATE delivery_dedup SET state = 'processing', lease_id = 'old', updated_at = ?2 WHERE account_id = ?1",
          account,
          updated,
        );
      expect((await sendEvent()).status).toBe(202);
      expect(pushes).toHaveLength(1);

      await stall(now - 120_000);
      expect(await sendEvent()).toMatchObject({ status: 409, headers: { "retry-after": "30" } });
      expect(await record()).toEqual({ state: "processing", lease_id: "old" });
      expect(pushes).toHaveLength(1);

      await stall(now - 120_001);
      const taken = await sendEvent();
      expect(taken.status).toBe(202);
      expect(JSON.parse(taken.text).status).toBe("accepted");
      expect((await record())?.state).toBe("done");
      expect((await record())?.lease_id).not.toBe("old");
      expect(pushes).toHaveLength(2);
    });
  });

  it("refuses a verification code from the millisecond at which it expires", async () => {
    const owner = await enrollNewDevice();
    const token = newToken();
    const expire = async (at: number) =>
      run(
        "UPDATE device_verifications SET expires_at = ?2 WHERE device_id = ?1",
        (await row(owner))?.id,
        at,
      );
    await pinned(async (now) => {
      await register(version, owner, { token });
      expect((await codeRow(owner))?.expires_at).toBe(now + 600_000);
      await expire(now);
      expect((await confirm(version, owner, codes[0]?.code)).status).toBe(422);
      expect((await row(owner))?.verified_at).toBeNull();
      // A refused code is used up too.
      expect(await codeRow(owner)).toBeNull();

      await register(version, owner, { token });
      await expire(now + 1);
      expect((await confirm(version, owner, codes[1]?.code)).status).toBe(200);
      expect((await row(owner))?.verified_at).toBe(now);
    });
  });

  it("records the use of a credential again only after more than an hour", async () => {
    const [owner, other] = [await enrollNewDevice(), await enrollNewDevice()];
    const used = async (target = owner) =>
      (
        await env.DB.prepare("SELECT last_used_at FROM relay_credentials WHERE account_id = ?1")
          .bind(target.enrolled.account_id)
          .first<{ last_used_at: number | null }>()
      )?.last_used_at;
    // The write runs after the response, so wait for its statement.
    let writes = 0;
    const DB = reporting((sql) => {
      if (/^\s*update\s+"?relay_credentials"?\s+set\s+"?last_used_at/i.test(sql)) writes += 1;
    });
    const useAfter = async (last: number | null) => {
      await run(
        "UPDATE relay_credentials SET last_used_at = ?2 WHERE account_id = ?1",
        owner.enrolled.account_id,
        last,
      );
      const before = writes;
      expect((await relay(version, owner, { DB })).status).toBe(202);
      // `vi.waitFor` would move the stopped clock.
      for (let tries = 0; tries < 1000 && writes === before; tries++)
        await new Promise((resolve) => setTimeout(resolve, 5));
      expect(writes).toBe(before + 1);
      return used();
    };
    const hour = 3_600_000;
    await pinned(async (now) => {
      expect(await useAfter(null)).toBe(now);
      expect(await useAfter(now - hour + 1)).toBe(now - hour + 1);
      expect(await useAfter(now - hour)).toBe(now - hour);
      expect(await useAfter(now - hour - 1)).toBe(now);
    });
    expect(await used(other)).toBeNull();
  });
});

describe.each(versions)("Enrollment in %s", (version) => {
  it("returns UUIDs, and the same ones when the same key enrolls again", async () => {
    const device = await newDeviceKey();
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
    const enroll = async () => {
      const challenge = await challengeFor("enroll");
      const response = await send(version, "POST", "/v1/enrollments", {
        body: {
          challenge,
          public_key: device.publicKey,
          signature: await device.sign(enrollmentMessage(challenge, device.publicKey)),
          invite_code: INVITE,
        },
        // The real limiter counts by address, and these requests have none.
        bindings: { CLIENT_RATE_LIMITER: { limit: async () => ({ success: true }) } },
      });
      return { status: response.status, body: JSON.parse(response.text) };
    };

    const created = await enroll();
    const repeated = await enroll();

    expect(created.status).toBe(201);
    expect(created.body.account_id).toMatch(uuid);
    expect(created.body.installation_id).toMatch(uuid);
    expect(created.body.installation_id).not.toBe(created.body.account_id);
    expect(repeated.status).toBe(200);
    expect(repeated.body.account_id).toBe(created.body.account_id);
    expect(repeated.body.installation_id).toBe(created.body.installation_id);
    const count = await env.DB.prepare(
      "SELECT count(*) AS n FROM installations WHERE account_id = ?1",
    )
      .bind(created.body.account_id)
      .first<{ n: number }>();
    expect(count?.n).toBe(1);
  });
});
