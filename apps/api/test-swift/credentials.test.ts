import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { relayCredentialMessage } from "../src/security/installation-key";
import { enrollNewDevice } from "../test/helpers/api";
import {
  bearer,
  challengeFor,
  type Owner,
  observed,
  resetObserved,
  run,
  send,
  versions,
} from "./support/versions";

beforeEach(resetObserved);

const credentials = async (owner: Owner) =>
  (
    await env.DB.prepare("SELECT * FROM relay_credentials WHERE account_id = ?1 ORDER BY rowid")
      .bind(owner.enrolled.account_id)
      .all<{ id: string; secret_hash: string; created_at: number; revoked_at: number | null }>()
  ).results;

/** Adds revoked credentials that were created at `time`. */
async function addOld(owner: Owner, count: number, time: number) {
  for (let index = 0; index < count; index++)
    await run(
      "INSERT INTO relay_credentials (id, account_id, secret_hash, created_at, revoked_at) VALUES (?1, ?2, ?3, ?4, 1)",
      crypto.randomUUID(),
      owner.enrolled.account_id,
      crypto.randomUUID().padEnd(43, "0"),
      time,
    );
}

describe.each(versions)("Relay credentials in %s", (version) => {
  async function rotate(owner: Owner, signer = owner, bindings = {}) {
    const challenge = await challengeFor("relay_credential");
    const message = relayCredentialMessage(challenge, owner.enrolled.installation_id);
    const body = { challenge, signature: await signer.device.sign(message) };
    const options = { headers: bearer(owner), body, bindings };
    return send(version, "POST", "/v1/relay-credentials/rotate", options);
  }

  it("does not count a rotation with an invalid signature", async () => {
    const [owner, other] = [await enrollNewDevice(), await enrollNewDevice()];

    const response = await rotate(owner, other);

    expect(response.status).toBe(401);
    expect(JSON.parse(response.text).detail).toBe("The signature is invalid.");
    expect(observed.steps).toHaveLength(1);
  });

  it("refuses an installation that changed its account after the session check", async () => {
    const [owner, other] = [await enrollNewDevice(), await enrollNewDevice()];
    // One account has at most one active installation, so make room first.
    await run(
      "UPDATE installations SET revoked_at = 1 WHERE id = ?1",
      other.enrolled.installation_id,
    );
    let queries = 0;
    const beforeSecondQuery = async () => {
      queries += 1;
      if (queries === 2)
        await run(
          "UPDATE installations SET account_id = ?2 WHERE id = ?1",
          owner.enrolled.installation_id,
          other.enrolled.account_id,
        );
    };
    const DB = {
      batch: env.DB.batch.bind(env.DB),
      prepare: (sql: string) => ({
        bind(...values: unknown[]) {
          const statement = env.DB.prepare(sql).bind(...values);
          return {
            all: () => beforeSecondQuery().then(() => statement.all()),
            raw: () => beforeSecondQuery().then(() => statement.raw()),
          };
        },
      }),
    };

    const response = await rotate(owner, owner, { DB });

    expect(queries).toBe(2);
    expect(response.status).toBe(401);
    expect(JSON.parse(response.text).detail).toBe("The signature is invalid.");
    expect(observed.steps).toHaveLength(1);
  });

  it("replaces every active credential of the account only", async () => {
    const [owner, other] = [await enrollNewDevice(), await enrollNewDevice()];
    await addOld(owner, 1, 1);
    await run(
      "INSERT INTO relay_credentials (id, account_id, secret_hash) VALUES (?1, ?2, ?3)",
      crypto.randomUUID(),
      owner.enrolled.account_id,
      crypto.randomUUID().padEnd(43, "0"),
    );
    const before = await credentials(owner);

    const response = await rotate(owner);

    expect(response.status).toBe(201);
    const body = JSON.parse(response.text);
    expect(Object.keys(body)).toEqual(["relay_credential_id", "relay_secret"]);
    const after = await credentials(owner);
    expect(after).toHaveLength(before.length + 1);
    // The time of an earlier revocation decides when the row is removed.
    expect(after[1]?.revoked_at).toBe(1);
    for (const row of [after[0], after[2]])
      expect(Math.abs((row?.revoked_at ?? 0) - Date.now())).toBeLessThan(10_000);
    expect(after[3]).toMatchObject({ id: body.relay_credential_id, revoked_at: null });
    expect(Math.abs((after[3]?.created_at ?? 0) - Date.now())).toBeLessThan(10_000);
    expect(await credentials(other)).toMatchObject([{ revoked_at: null }]);
    expect(observed.steps.slice(1)).toEqual([
      `installation relay-credential-rotate:${owner.enrolled.installation_id}`,
    ]);
  });

  it("counts the credentials of the account in the last hour", async () => {
    const [owner, other] = [await enrollNewDevice(), await enrollNewDevice()];
    const hour = 60 * 60 * 1000;
    await addOld(other, 10, Date.now());
    await addOld(owner, 10, Date.now() - hour - 1000);
    await addOld(owner, 8, Date.now() - hour + 60_000);

    expect((await rotate(owner)).status).toBe(201);
    const before = await credentials(owner);
    const limited = await rotate(owner);

    expect(limited).toMatchObject({ status: 429, headers: { "retry-after": "3600" } });
    expect(await credentials(owner)).toEqual(before);
  });

  it.each([
    "UPDATE installations SET revoked_at = 1 WHERE id = ?1",
    `UPDATE notification_accounts SET state = 'disabled'
     WHERE id = (SELECT account_id FROM installations WHERE id = ?1)`,
  ])("keeps the credential after %s", async (sql) => {
    const owner = await enrollNewDevice();
    observed.beforeWrite = () => run(sql, owner.enrolled.installation_id);

    const response = await rotate(owner);

    expect(response.status).toBe(401);
    expect(JSON.parse(response.text).detail).toBe("The installation is not active.");
    expect(await credentials(owner)).toMatchObject([{ revoked_at: null }]);
  });

  it("refuses a session whose account does not own the installation", async () => {
    const [owner, other] = [await enrollNewDevice(), await enrollNewDevice()];
    observed.beforeWrite = () =>
      run(
        "UPDATE installations SET account_id = ?2, revoked_at = NULL WHERE id = ?1",
        owner.enrolled.installation_id,
        other.enrolled.account_id,
      );
    // One account has at most one active installation, so make room first.
    await run(
      "UPDATE installations SET revoked_at = 1 WHERE id = ?1",
      other.enrolled.installation_id,
    );

    expect((await rotate(owner)).status).toBe(429);
    expect(await credentials(owner)).toMatchObject([{ revoked_at: null }]);
    expect(await credentials(other)).toMatchObject([{ revoked_at: null }]);
  });

  it("revokes only an active credential of the account", async () => {
    const [owner, other] = [await enrollNewDevice(), await enrollNewDevice()];
    const revoke = (id: string | undefined, method = "DELETE") =>
      send(version, method, `/v1/relay-credentials/${id}`, { headers: bearer(owner) });
    const id = owner.enrolled.relay_credential_id;

    const outcomes = [
      await revoke(other.enrolled.relay_credential_id),
      await revoke(id?.toUpperCase()),
      await revoke("rotate"),
      await revoke(""),
      await revoke(`${id}/`),
      await revoke(id, "GET"),
      await revoke(id?.replaceAll("-", "%2D")),
      await revoke(id),
    ];

    expect(outcomes.map(({ status }) => status)).toEqual([404, 404, 422, 404, 404, 404, 204, 404]);
    const [row] = await credentials(owner);
    expect(Math.abs((row?.revoked_at ?? 0) - Date.now())).toBeLessThan(10_000);
    expect(await credentials(other)).toMatchObject([{ revoked_at: null }]);
    const key = `installation relay-credential-revoke:${owner.enrolled.installation_id}`;
    expect(observed.steps.filter((step) => step.startsWith("installation"))).toEqual(
      Array(4).fill(key),
    );
  });
});
