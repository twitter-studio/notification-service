import { env } from "cloudflare:workers";
import {
  type BearerTokenHash,
  createDb,
  createDeviceVerification,
  type DeviceTokenFingerprint,
  deleteAccountFromInstallation,
  deleteExpiredDeviceVerifications,
  deleteStaleDevices,
  disableDeviceByUser,
  enableDeviceByUser,
  invalidateDevice,
  listActiveDevices,
  markDeviceVerified,
  revokeInstallation,
} from "@notification-service/db";
import { describe, expect, it } from "vitest";
import {
  ciphertextOf,
  consumedChallenge,
  deviceIdOf,
  fingerprintOf,
  issueVerification,
  newAccount,
  type Owner,
  registerToken,
  registerVerified,
  TOPIC,
  testDb,
  testHash,
  unique,
  verifyDevice,
} from "./helpers";

async function revoke(owner: Owner) {
  await env.DB.prepare("UPDATE installations SET revoked_at = ? WHERE id = ?")
    .bind(Date.now(), owner.installationId)
    .run();
}

async function setAccountState(owner: Owner, state: string) {
  await env.DB.prepare("UPDATE notification_accounts SET state = ? WHERE id = ?")
    .bind(state, owner.accountId)
    .run();
}

describe("Device registration", () => {
  it("withholds delivery until token ownership is verified", async () => {
    const db = testDb();
    const alice = await newAccount(db);
    const token = unique("token");
    const device = deviceIdOf(await registerToken(db, alice, token));

    expect(await listActiveDevices(db, alice.accountId)).toEqual([]);

    expect(await verifyDevice(db, alice, device)).toBe(true);
    expect((await listActiveDevices(db, alice.accountId)).map((d) => d.id)).toEqual([device]);
  });

  it("returns only the account's eligible devices as destinations", async () => {
    const db = testDb();
    const alice = await newAccount(db);
    const bob = await newAccount(db);
    const aliceDevice = await registerVerified(db, alice, unique("token"));
    await registerVerified(db, bob, unique("token"));

    expect((await listActiveDevices(db, alice.accountId)).map((d) => d.id)).toEqual([aliceDevice]);
  });

  it("retains one verified device on re-registration with the same token", async () => {
    const db = testDb();
    const alice = await newAccount(db);
    const token = unique("token");
    const first = await registerVerified(db, alice, token);

    expect(deviceIdOf(await registerToken(db, alice, token))).toBe(first);
    expect(await listActiveDevices(db, alice.accountId)).toHaveLength(1);
  });

  it("updates the same device on token change and withholds delivery until verified again", async () => {
    const db = testDb();
    const alice = await newAccount(db);
    const first = await registerVerified(db, alice, unique("old-token"));
    const newToken = unique("new-token");

    expect(deviceIdOf(await registerToken(db, alice, newToken))).toBe(first);
    expect(await listActiveDevices(db, alice.accountId)).toEqual([]);

    expect(await verifyDevice(db, alice, first)).toBe(true);
    expect((await listActiveDevices(db, alice.accountId)).map((d) => d.tokenFingerprint)).toEqual([
      fingerprintOf(newToken),
    ]);
  });

  it("allows multiple unverified registrations for the same token and excludes them all from delivery", async () => {
    const db = testDb();
    const first = await newAccount(db);
    const second = await newAccount(db);
    const token = unique("token");

    const results = await Promise.all([
      registerToken(db, first, token),
      registerToken(db, second, token),
    ]);

    for (const result of results) {
      expect(
        await env.DB.prepare("SELECT id FROM devices WHERE id = ?")
          .bind(deviceIdOf(result))
          .first(),
      ).not.toBeNull();
    }
    expect(await listActiveDevices(db, first.accountId)).toEqual([]);
    expect(await listActiveDevices(db, second.accountId)).toEqual([]);
  });

  it("preserves a paused device and its row when another account registers the same token", async () => {
    const db = testDb();
    const owner = await newAccount(db);
    const attacker = await newAccount(db);
    const token = unique("token");
    const ownerDevice = deviceIdOf(await registerToken(db, owner, token));
    await disableDeviceByUser(db, { accountId: owner.accountId, deviceId: ownerDevice });

    deviceIdOf(await registerToken(db, attacker, token));

    const row = await env.DB.prepare("SELECT state FROM devices WHERE id = ?")
      .bind(ownerDevice)
      .first<{ state: string }>();
    expect(row?.state).toBe("disabled_by_user");
  });

  it("transfers a verified token to the newly verified owner and stops delivery to the previous owner", async () => {
    const db = testDb();
    const before = await newAccount(db);
    const after = await newAccount(db);
    const token = unique("token");
    await registerVerified(db, before, token);

    const afterDevice = await registerVerified(db, after, token);

    expect((await listActiveDevices(db, after.accountId)).map((d) => d.id)).toEqual([afterDevice]);
    expect(await listActiveDevices(db, before.accountId)).toEqual([]);
  });

  it("excludes preemptive registrations from delivery and allows the legitimate device to verify despite repeated attempts", async () => {
    const db = testDb();
    const owner = await newAccount(db);
    const attacker = await newAccount(db);
    const token = unique("token");
    const ownerDevice = deviceIdOf(await registerToken(db, owner, token));

    for (let i = 0; i < 3; i++) deviceIdOf(await registerToken(db, attacker, token));

    expect(await verifyDevice(db, owner, ownerDevice)).toBe(true);
    expect((await listActiveDevices(db, owner.accountId)).map((d) => d.id)).toEqual([ownerDevice]);
    expect(await listActiveDevices(db, attacker.accountId)).toEqual([]);
  });

  it("leaves data unchanged on verification with a foreign account, stale token, revoked installation, or inactive account", async () => {
    const db = testDb();
    const holder = await newAccount(db);
    const token = unique("token");
    const holderDevice = await registerVerified(db, holder, token);

    const stranger = await newAccount(db);
    const strangerDevice = deviceIdOf(await registerToken(db, stranger, token));
    // Another account's device cannot even receive a verification record.
    expect(await issueVerification(db, holder, strangerDevice)).toBeUndefined();
    const strangerCode = await issueVerification(db, stranger, strangerDevice);
    expect(
      await markDeviceVerified(db, {
        accountId: holder.accountId,
        deviceId: strangerDevice,
        codeHash: strangerCode ?? testHash(),
      }),
    ).toBe(false);
    // The token changed after the verification record was written.
    const changed = await issueVerification(db, stranger, strangerDevice);
    await registerToken(db, stranger, unique("other"));
    expect(
      await markDeviceVerified(db, {
        accountId: stranger.accountId,
        deviceId: strangerDevice,
        codeHash: changed ?? testHash(),
      }),
    ).toBe(false);
    for (const makeInvalid of [revoke, (owner: Owner) => setAccountState(owner, "disabled")]) {
      const other = await newAccount(db);
      const otherDevice = deviceIdOf(await registerToken(db, other, token));
      const code = await issueVerification(db, other, otherDevice);
      await makeInvalid(other);

      expect(
        await markDeviceVerified(db, {
          accountId: other.accountId,
          deviceId: otherDevice,
          codeHash: code ?? testHash(),
        }),
      ).toBe(false);
    }

    expect((await listActiveDevices(db, holder.accountId)).map((d) => d.id)).toEqual([
      holderDevice,
    ]);
  });

  it("verifies only when the recorded token fingerprint, environment, and topic still match the device", async () => {
    const db = testDb();
    const alice = await newAccount(db);
    const token = unique("token");
    const device = deviceIdOf(await registerToken(db, alice, token));

    for (const [apnsEnvironment, topic] of [
      ["production", TOPIC],
      ["sandbox", "other.topic"],
    ] as const) {
      await registerToken(db, alice, token);
      const codeHash = await issueVerification(db, alice, device);
      await registerToken(db, alice, token, apnsEnvironment, topic);

      expect(
        await markDeviceVerified(db, {
          accountId: alice.accountId,
          deviceId: device,
          codeHash: codeHash ?? testHash(),
        }),
      ).toBe(false);
    }
    expect(await listActiveDevices(db, alice.accountId)).toEqual([]);
  });

  it("rejects incorrect, expired, and previously used codes", async () => {
    const db = testDb();
    const alice = await newAccount(db);
    const device = deviceIdOf(await registerToken(db, alice, unique("token")));
    const mark = (codeHash: BearerTokenHash | undefined) =>
      markDeviceVerified(db, {
        accountId: alice.accountId,
        deviceId: device,
        codeHash: codeHash ?? testHash(),
      });

    await issueVerification(db, alice, device);
    expect(await mark(testHash())).toBe(false);
    const expired = await issueVerification(db, alice, device, new Date(Date.now() - 1));
    expect(await mark(expired)).toBe(false);
    // Delete a matching record even if the code has expired.
    const left = await env.DB.prepare(
      "SELECT count(*) AS count FROM device_verifications WHERE device_id = ?",
    )
      .bind(device)
      .first<{ count: number }>();
    expect(left?.count).toBe(0);

    const valid = await issueVerification(db, alice, device);
    expect(await mark(valid)).toBe(true);
    await registerToken(db, alice, unique("token"));
    expect(await mark(valid)).toBe(false);
  });

  it("replaces the previous code when writing a new verification record", async () => {
    const db = testDb();
    const alice = await newAccount(db);
    const device = deviceIdOf(await registerToken(db, alice, unique("token")));
    const first = await issueVerification(db, alice, device);
    const second = await issueVerification(db, alice, device);

    expect(
      await markDeviceVerified(db, {
        accountId: alice.accountId,
        deviceId: device,
        codeHash: first ?? testHash(),
      }),
    ).toBe(false);
    expect(
      await markDeviceVerified(db, {
        accountId: alice.accountId,
        deviceId: device,
        codeHash: second ?? testHash(),
      }),
    ).toBe(true);
  });

  it("rejects registration for a foreign installation, revoked installation, or disabled account", async () => {
    const db = testDb();
    const alice = await newAccount(db);
    const bob = await newAccount(db);
    const revoked = await newAccount(db);
    const disabled = await newAccount(db);
    await revoke(revoked);
    await setAccountState(disabled, "disabled");

    expect(
      await registerToken(
        db,
        { accountId: bob.accountId, installationId: alice.installationId },
        unique("token"),
      ),
    ).toEqual({ kind: "rejected" });
    expect(await registerToken(db, revoked, unique("token"))).toEqual({ kind: "rejected" });
    expect(await registerToken(db, disabled, unique("token"))).toEqual({ kind: "rejected" });
  });

  it("treats identical tokens in sandbox and production as separate tokens", async () => {
    const db = testDb();
    const sandbox = await newAccount(db);
    const production = await newAccount(db);
    const token = unique("token");
    await registerVerified(db, sandbox, token);

    expect((await registerToken(db, production, token, "production")).kind).toBe("registered");
    expect(await listActiveDevices(db, sandbox.accountId)).toHaveLength(1);
  });
});

describe("Device status", () => {
  it("allows pausing and resuming only devices belonging to the caller's account", async () => {
    const db = testDb();
    const alice = await newAccount(db);
    const bob = await newAccount(db);
    const device = await registerVerified(db, alice, unique("token"));

    expect(await disableDeviceByUser(db, { accountId: bob.accountId, deviceId: device })).toBe(
      false,
    );
    expect(await listActiveDevices(db, alice.accountId)).toHaveLength(1);

    expect(await disableDeviceByUser(db, { accountId: alice.accountId, deviceId: device })).toBe(
      true,
    );
    expect(await enableDeviceByUser(db, { accountId: bob.accountId, deviceId: device })).toBe(
      false,
    );
    expect(await listActiveDevices(db, alice.accountId)).toEqual([]);
  });

  it("preserves a user pause across token re-registration and resumes delivery when the user opts in", async () => {
    const db = testDb();
    const alice = await newAccount(db);
    const token = unique("token");
    const device = await registerVerified(db, alice, token);
    await disableDeviceByUser(db, { accountId: alice.accountId, deviceId: device });

    deviceIdOf(await registerToken(db, alice, token));
    expect(await listActiveDevices(db, alice.accountId)).toEqual([]);

    expect(await enableDeviceByUser(db, { accountId: alice.accountId, deviceId: device })).toBe(
      true,
    );
    expect(await listActiveDevices(db, alice.accountId)).toHaveLength(1);
  });

  it("disables devices invalidated by APNs and resumes delivery when the same installation re-registers", async () => {
    const db = testDb();
    const alice = await newAccount(db);
    const token = unique("token");
    const device = await registerVerified(db, alice, token);

    expect(
      await invalidateDevice(db, {
        deviceId: device,
        tokenFingerprint: fingerprintOf(token),
        registrationCiphertext: ciphertextOf(token),
        invalidatedBefore: new Date(),
        apnsEnvironment: "sandbox",
        topic: TOPIC,
      }),
    ).toBe(true);
    expect(await listActiveDevices(db, alice.accountId)).toEqual([]);

    deviceIdOf(await registerToken(db, alice, token));
    expect(await listActiveDevices(db, alice.accountId)).toHaveLength(1);
  });

  it("preserves a replacement token when APNs invalidates the token used for delivery", async () => {
    const db = testDb();
    const alice = await newAccount(db);
    const oldToken = unique("old-token");
    const device = await registerVerified(db, alice, oldToken);
    const newToken = unique("new-token");
    deviceIdOf(await registerToken(db, alice, newToken));
    await verifyDevice(db, alice, device);

    expect(
      await invalidateDevice(db, {
        deviceId: device,
        tokenFingerprint: fingerprintOf(oldToken),
        registrationCiphertext: ciphertextOf(oldToken),
        invalidatedBefore: new Date(),
        apnsEnvironment: "sandbox",
        topic: TOPIC,
      }),
    ).toBe(false);
    expect(await listActiveDevices(db, alice.accountId)).toHaveLength(1);
  });
});

describe("Device verification records", () => {
  it("deletes only expired records", async () => {
    const db = testDb();
    const alice = await newAccount(db);
    const bob = await newAccount(db);
    const before = new Date("2001-01-01T00:00:00.000Z");
    const expired = deviceIdOf(await registerToken(db, alice, unique("token")));
    const pending = deviceIdOf(await registerToken(db, bob, unique("token")));
    await issueVerification(db, alice, expired, new Date(before.getTime() - 1));
    await issueVerification(db, bob, pending, before);

    await deleteExpiredDeviceVerifications(db, before);

    const rows = await env.DB.prepare(
      "SELECT device_id FROM device_verifications WHERE device_id IN (?, ?)",
    )
      .bind(expired, pending)
      .all<{ device_id: string }>();
    expect(rows.results.map((row) => row.device_id)).toEqual([pending]);
  });

  it("removes verification records and devices even during verification on installation revocation or account deletion", async () => {
    const db = testDb();
    const revoked = await newAccount(db);
    const deleted = await newAccount(db);
    const devices = [
      deviceIdOf(await registerToken(db, revoked, unique("token"))),
      deviceIdOf(await registerToken(db, deleted, unique("token"))),
    ];
    await issueVerification(db, revoked, devices[0] ?? "");
    await issueVerification(db, deleted, devices[1] ?? "");

    expect(await revokeInstallation(db, revoked)).toBe(true);
    expect(
      await deleteAccountFromInstallation(db, { ...deleted, challenge: consumedChallenge() }),
    ).toBe(true);

    for (const table of ["device_verifications", "devices"]) {
      const column = table === "devices" ? "id" : "device_id";
      const row = await env.DB.prepare(
        `SELECT count(*) AS count FROM ${table} WHERE ${column} IN (?, ?)`,
      )
        .bind(...devices)
        .first<{ count: number }>();
      expect(row?.count, table).toBe(0);
    }
  });

  it("records a verification attempt only for the current unverified device token", async () => {
    const db = testDb();
    const alice = await newAccount(db);
    const token = unique("token");
    const device = deviceIdOf(await registerToken(db, alice, token));
    const place = (
      tokenFingerprint: DeviceTokenFingerprint,
      apnsEnvironment: "sandbox" | "production" = "sandbox",
    ) =>
      createDeviceVerification(db, {
        accountId: alice.accountId,
        deviceId: device,
        codeHash: testHash(),
        expiresAt: new Date(Date.now() + 60_000),
        tokenFingerprint,
        apnsEnvironment,
        topic: TOPIC,
      });

    expect(await place(fingerprintOf(unique("other")))).toBe(false);
    expect(await place(fingerprintOf(token), "production")).toBe(false);
    expect(await place(fingerprintOf(token))).toBe(true);
    await verifyDevice(db, alice, device);
    expect(await place(fingerprintOf(token))).toBe(false);
  });
});

describe("Stale device cleanup", () => {
  const before = new Date("2026-10-01T00:00:00.000Z");
  const old = before.getTime() - 1;
  const recent = before.getTime() + 1;
  const window = { invalidatedBefore: before, unverifiedBefore: before };

  async function setUpdatedAt(deviceId: string, updatedAt: number) {
    await env.DB.prepare("UPDATE devices SET updated_at = ? WHERE id = ?")
      .bind(updatedAt, deviceId)
      .run();
  }

  async function deviceAt(
    db: ReturnType<typeof testDb>,
    setup: (owner: Owner, deviceId: string, token: string) => Promise<void>,
    updatedAt: number,
  ) {
    const owner = await newAccount(db);
    const token = unique("token");
    const deviceId = deviceIdOf(await registerToken(db, owner, token));
    await setup(owner, deviceId, token);
    await setUpdatedAt(deviceId, updatedAt);
    return deviceId;
  }

  async function deleteAll(db: ReturnType<typeof testDb>) {
    let afterRowid = 0;
    let deleted = 0;
    for (;;) {
      const result = await deleteStaleDevices(db, { ...window, afterRowid });
      deleted += result.deleted;
      afterRowid = result.lastRowid;
      if (result.selected === 0) return deleted;
    }
  }

  it("expires devices invalidated by APNs and stale unverified devices while retaining paused and verified devices", async () => {
    const db = testDb();
    const invalidate = async (owner: Owner, deviceId: string, token: string) => {
      await verifyDevice(db, owner, deviceId);
      await invalidateDevice(db, {
        deviceId,
        tokenFingerprint: fingerprintOf(token),
        registrationCiphertext: ciphertextOf(token),
        invalidatedBefore: new Date(),
        apnsEnvironment: "sandbox",
        topic: TOPIC,
      });
    };
    const pending = async (owner: Owner, deviceId: string) => {
      await issueVerification(db, owner, deviceId);
    };
    const verify = async (owner: Owner, deviceId: string) => {
      await verifyDevice(db, owner, deviceId);
    };
    const disable = async (owner: Owner, deviceId: string) => {
      await disableDeviceByUser(db, { accountId: owner.accountId, deviceId });
    };
    const removed = [
      await deviceAt(db, invalidate, old),
      await deviceAt(db, pending, old),
      await deviceAt(db, async () => {}, old),
    ];
    const kept = [
      await deviceAt(db, invalidate, recent),
      await deviceAt(db, async () => {}, recent),
      await deviceAt(db, verify, old),
      await deviceAt(db, disable, old),
    ];

    expect(await deleteAll(db)).toBeGreaterThanOrEqual(removed.length);

    const exists = async (id: string) =>
      (await env.DB.prepare("SELECT id FROM devices WHERE id = ?").bind(id).first()) !== null;
    for (const id of removed) expect(await exists(id), id).toBe(false);
    for (const id of kept) expect(await exists(id), id).toBe(true);
    // Pending verification records are removed as well.
    const verifications = await env.DB.prepare(
      `SELECT count(*) AS count FROM device_verifications WHERE device_id IN (${removed.map(() => "?").join(",")})`,
    )
      .bind(...removed)
      .first<{ count: number }>();
    expect(verifications?.count).toBe(0);
  });

  it("releases the unique fingerprint on removal of an invalidated verified device so another account can verify the same token", async () => {
    const db = testDb();
    const before = await newAccount(db);
    const token = unique("token");
    const device = await registerVerified(db, before, token);
    expect(
      await invalidateDevice(db, {
        deviceId: device,
        tokenFingerprint: fingerprintOf(token),
        registrationCiphertext: ciphertextOf(token),
        invalidatedBefore: new Date(),
        apnsEnvironment: "sandbox",
        topic: TOPIC,
      }),
    ).toBe(true);
    await setUpdatedAt(device, old);

    await deleteAll(db);

    const rows = await env.DB.prepare(
      "SELECT count(*) AS count FROM devices WHERE token_fingerprint = ?",
    )
      .bind(fingerprintOf(token))
      .first<{ count: number }>();
    expect(rows?.count).toBe(0);
    const after = await newAccount(db);
    const afterDevice = await registerVerified(db, after, token);
    expect((await listActiveDevices(db, after.accountId)).map((d) => d.id)).toEqual([afterDevice]);
  });

  it("preserves devices re-registered, paused, or verified between selection and deletion", async () => {
    const db = testDb();
    const changes: ((owner: Owner, deviceId: string, token: string) => Promise<void>)[] = [
      async (owner, _, token) => {
        await registerToken(db, owner, token);
      },
      async (owner, deviceId) => {
        await disableDeviceByUser(db, { accountId: owner.accountId, deviceId });
      },
      async (owner, deviceId) => {
        await verifyDevice(db, owner, deviceId);
      },
    ];
    for (const change of changes) {
      const owner = await newAccount(db);
      const token = unique("token");
      const deviceId = deviceIdOf(await registerToken(db, owner, token));
      await setUpdatedAt(deviceId, old);
      // A concurrent request updates the device just before the deletion batch.
      const racing = new Proxy(env.DB, {
        get(target, property, receiver) {
          if (property === "batch") {
            return async (statements: D1PreparedStatement[]) => {
              await change(owner, deviceId, token);
              return target.batch(statements);
            };
          }
          const value = Reflect.get(target, property, receiver);
          return typeof value === "function" ? value.bind(target) : value;
        },
      }) as D1Database;
      // Restrict selection to this device.
      const rowid = await env.DB.prepare("SELECT rowid FROM devices WHERE id = ?")
        .bind(deviceId)
        .first<{ rowid: number }>();

      const result = await deleteStaleDevices(
        createDb(racing),
        { ...window, afterRowid: (rowid?.rowid ?? 1) - 1 },
        1,
      );

      expect(result.selected).toBe(1);
      expect(result.deleted).toBe(0);
      expect(
        await env.DB.prepare("SELECT id FROM devices WHERE id = ?").bind(deviceId).first(),
      ).not.toBeNull();
    }
  });

  it("selects up to the batch limit and resumes after the last rowid", async () => {
    const db = testDb();
    const at = new Date("2001-01-01T00:00:00.000Z");
    const ids: string[] = [];
    for (let index = 0; index < 3; index++) {
      const owner = await newAccount(db);
      const deviceId = deviceIdOf(await registerToken(db, owner, unique("token")));
      await setUpdatedAt(deviceId, at.getTime() - 1);
      ids.push(deviceId);
    }
    const window2001 = { invalidatedBefore: at, unverifiedBefore: at };

    const first = await deleteStaleDevices(db, window2001, 2);
    const second = await deleteStaleDevices(db, { ...window2001, afterRowid: first.lastRowid }, 2);

    expect([first.selected, first.deleted]).toEqual([2, 2]);
    expect([second.selected, second.deleted]).toEqual([1, 1]);
    expect(second.lastRowid).toBeGreaterThan(first.lastRowid);
  });
});
