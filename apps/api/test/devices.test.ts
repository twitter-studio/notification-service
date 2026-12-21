import { env } from "cloudflare:workers";
import { createDb, listActiveDevices } from "@notification-service/db";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app";
import type { DeviceVerificationPush } from "../src/devices/verification";
import { deviceMessage, sessionMessage } from "../src/security/installation-key";
import {
  call,
  type DeviceKey,
  type Enrolled,
  enrollNewDevice,
  expectProblem,
  issueTestChallenge,
} from "./helpers/api";
import { newDeviceKey } from "./helpers/device-key";
import { jsonHeaders } from "./helpers/http";
import { expectLimitReached, outcomeOf } from "./helpers/rate-limit";

const TOPIC = "com.twitter-studio.Tweetbox";

function newApnsToken(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

/** Test app that records verification pushes without sending them. */
function appWithPushes() {
  const pushes: DeviceVerificationPush[] = [];
  const app = createApp({
    sendDeviceVerification: async (push) => {
      pushes.push(push);
      return true;
    },
  });
  return { app, pushes };
}

type App = ReturnType<typeof createApp>;

async function request(
  app: App,
  method: string,
  path: string,
  token: string | undefined,
  body?: unknown,
  configuredTopic: string = env.APNS_TOPICS,
) {
  const headers = jsonHeaders();
  if (token !== undefined) headers.Authorization = `Bearer ${token}`;
  return app.request(
    `https://notification.test${path}`,
    { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) },
    { ...env, APNS_TOPICS: configuredTopic },
  );
}

type DeviceInput = {
  apnsToken: string;
  apnsEnvironment?: "sandbox" | "production";
  topic?: string;
  enabled?: boolean;
};

/** Register a device. Use `overrides` to change the signed values or request payload. */
async function putDevice(
  app: App,
  owner: { device: DeviceKey; enrolled: Enrolled },
  input: DeviceInput,
  overrides: {
    installationId?: string;
    challenge?: string;
    signature?: string;
    token?: string;
    signer?: DeviceKey;
    configuredTopic?: string;
  } = {},
) {
  const apnsEnvironment = input.apnsEnvironment ?? "sandbox";
  const topic = input.topic ?? TOPIC;
  const installationId = overrides.installationId ?? owner.enrolled.installation_id;
  const challenge = overrides.challenge ?? (await issueTestChallenge("device"));
  const signature =
    overrides.signature ??
    (await (overrides.signer ?? owner.device).sign(
      deviceMessage(challenge, owner.enrolled.installation_id, {
        apnsEnvironment,
        topic,
        apnsToken: input.apnsToken.toLowerCase(),
        enabled: input.enabled,
      }),
    ));
  return request(
    app,
    "PUT",
    `/v1/devices/${installationId}`,
    overrides.token ?? owner.enrolled.session.token,
    {
      apns_token: input.apnsToken,
      apns_environment: apnsEnvironment,
      topic,
      ...(input.enabled === undefined ? {} : { enabled: input.enabled }),
      challenge,
      signature,
    },
    overrides.configuredTopic,
  );
}

async function confirm(
  app: App,
  enrolled: Enrolled,
  code: string,
  installationId = enrolled.installation_id,
) {
  return request(
    app,
    "POST",
    `/v1/devices/${installationId}/verification`,
    enrolled.session.token,
    {
      code,
    },
  );
}

type DeviceResult = {
  device_id: string;
  state: string;
  verified: boolean;
  verification_sent?: boolean;
};

async function activeDeviceIds(enrolled: Enrolled) {
  return (await listActiveDevices(createDb(env.DB), enrolled.account_id)).map(
    (device) => device.id,
  );
}

describe("Device registration", () => {
  it("sends a verification push on registration and enables delivery when the app returns the code", async () => {
    const { app, pushes } = appWithPushes();
    const owner = await enrollNewDevice();
    const apnsToken = newApnsToken();

    const response = await putDevice(app, owner, { apnsToken });

    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const body = await response.json<DeviceResult>();
    expect(body).toMatchObject({ state: "active", verified: false, verification_sent: true });
    expect(await activeDeviceIds(owner.enrolled)).toEqual([]);
    expect(pushes).toHaveLength(1);
    const [push] = pushes;
    expect(push).toMatchObject({
      deviceId: body.device_id,
      apnsToken,
      apnsEnvironment: "sandbox",
      topic: TOPIC,
    });
    expect(push?.code).toMatch(/^tsv_[A-Za-z0-9_-]{43}$/);

    const confirmed = await confirm(app, owner.enrolled, push?.code ?? "");

    expect(confirmed.status).toBe(200);
    expect(await confirmed.json()).toMatchObject({ device_id: body.device_id, verified: true });
    expect(await activeDeviceIds(owner.enrolled)).toEqual([body.device_id]);
    // Keep plaintext tokens and codes out of the database.
    const rows = await env.DB.prepare("SELECT * FROM devices WHERE id = ?")
      .bind(body.device_id)
      .all();
    expect(JSON.stringify(rows.results)).not.toContain(apnsToken);
  });

  it("preserves verification and skips the push when re-registering the same token", async () => {
    const { app, pushes } = appWithPushes();
    const owner = await enrollNewDevice();
    const apnsToken = newApnsToken();
    await putDevice(app, owner, { apnsToken });
    await confirm(app, owner.enrolled, pushes[0]?.code ?? "");

    const again = await (
      await putDevice(app, owner, { apnsToken: apnsToken.toUpperCase() })
    ).json<DeviceResult>();

    expect(again).toMatchObject({ verified: true, verification_sent: false });
    expect(pushes).toHaveLength(1);
  });

  it("requires fresh verification after token rotation and rejects the old code", async () => {
    const { app, pushes } = appWithPushes();
    const owner = await enrollNewDevice();
    await putDevice(app, owner, { apnsToken: newApnsToken() });
    const oldCode = pushes[0]?.code ?? "";

    const rotated = await (
      await putDevice(app, owner, { apnsToken: newApnsToken() })
    ).json<DeviceResult>();

    expect(rotated).toMatchObject({ verified: false, verification_sent: true });
    await expectProblem(await confirm(app, owner.enrolled, oldCode), 422);
    expect((await confirm(app, owner.enrolled, pushes[1]?.code ?? "")).status).toBe(200);
  });

  it("returns 404 when registering, verifying, or stopping another account's device", async () => {
    const { app, pushes } = appWithPushes();
    const alice = await enrollNewDevice();
    const bob = await enrollNewDevice();
    await putDevice(app, bob, { apnsToken: newApnsToken() });
    await confirm(app, bob.enrolled, pushes[0]?.code ?? "");
    const bobDevices = await activeDeviceIds(bob.enrolled);

    await expectProblem(
      await putDevice(
        app,
        alice,
        { apnsToken: newApnsToken() },
        { installationId: bob.enrolled.installation_id },
      ),
      404,
    );
    await expectProblem(
      await confirm(app, alice.enrolled, "tsv_x", bob.enrolled.installation_id),
      404,
    );
    await expectProblem(
      await request(
        app,
        "DELETE",
        `/v1/devices/${bob.enrolled.installation_id}`,
        alice.enrolled.session.token,
      ),
      404,
    );
    expect(await activeDeviceIds(bob.enrolled)).toEqual(bobDevices);
  });

  it("prevents a second account from taking over a verified device by registering the same token without receiving the code", async () => {
    const { app, pushes } = appWithPushes();
    const alice = await enrollNewDevice();
    const attacker = await enrollNewDevice();
    const apnsToken = newApnsToken();
    await putDevice(app, alice, { apnsToken });
    await confirm(app, alice.enrolled, pushes[0]?.code ?? "");
    const aliceDevices = await activeDeviceIds(alice.enrolled);

    expect((await putDevice(app, attacker, { apnsToken })).status).toBe(200);
    // The push reaches the legitimate device, so the other account does not know the code.
    await expectProblem(await confirm(app, attacker.enrolled, pushes[0]?.code ?? ""), 422);

    expect(await activeDeviceIds(alice.enrolled)).toEqual(aliceDevices);
    expect(await activeDeviceIds(attacker.enrolled)).toEqual([]);
  });

  it("rejects missing sessions, altered signed values, signatures by another key, and wrong-purpose challenges", async () => {
    const { app } = appWithPushes();
    const owner = await enrollNewDevice();
    const apnsToken = newApnsToken();

    await expectProblem(await putDevice(app, owner, { apnsToken }, { token: "" }), 401);
    const challenge = await issueTestChallenge("device");
    const signedOther = await owner.device.sign(
      deviceMessage(challenge, owner.enrolled.installation_id, {
        apnsEnvironment: "sandbox",
        topic: TOPIC,
        apnsToken: newApnsToken(),
      }),
    );
    await expectProblem(
      await putDevice(app, owner, { apnsToken }, { challenge, signature: signedOther }),
      401,
    );
    await expectProblem(
      await putDevice(app, owner, { apnsToken }, { signer: await newDeviceKey() }),
      401,
    );
    await expectProblem(
      await putDevice(
        app,
        owner,
        { apnsToken },
        { challenge: await issueTestChallenge("session") },
      ),
      401,
    );
    expect(await activeDeviceIds(owner.enrolled)).toEqual([]);
  });

  it("prevents registering twice with the same challenge", async () => {
    const { app } = appWithPushes();
    const owner = await enrollNewDevice();
    const apnsToken = newApnsToken();
    const challenge = await issueTestChallenge("device");
    expect((await putDevice(app, owner, { apnsToken }, { challenge })).status).toBe(200);

    await expectProblem(await putDevice(app, owner, { apnsToken }, { challenge }), 409);
  });

  it.each([
    ["com.example.Other", TOPIC],
    ["com.twitter-studio.Tweetbot", TOPIC],
    [TOPIC.toLowerCase(), TOPIC],
    [TOPIC, `${TOPIC},com.example.Other`],
    [TOPIC, ` ${TOPIC}`],
    ["", ""],
    [`${TOPIC},com.example.Other`, `${TOPIC},com.example.Other`],
  ])("rejects registration for topic %j with APNS_TOPICS=%j", async (topic, configuredTopic) => {
    const { app, pushes } = appWithPushes();
    const owner = await enrollNewDevice();
    const response = await putDevice(
      app,
      owner,
      { apnsToken: newApnsToken(), topic },
      { configuredTopic },
    );
    await expectProblem(response, 422);
    expect(pushes).toHaveLength(0);
  });

  it("returns 422 for malformed tokens and IDs that are not UUIDs", async () => {
    const { app } = appWithPushes();
    const owner = await enrollNewDevice();

    await expectProblem(await putDevice(app, owner, { apnsToken: "not-hex" }), 422);
    await expectProblem(
      await putDevice(app, owner, { apnsToken: newApnsToken() }, { installationId: "not-a-uuid" }),
      422,
    );
  });

  it("rejects an incorrect code", async () => {
    const { app } = appWithPushes();
    const owner = await enrollNewDevice();
    await putDevice(app, owner, { apnsToken: newApnsToken() });

    await expectProblem(await confirm(app, owner.enrolled, `tsv_${"A".repeat(43)}`), 422);
    expect(await activeDeviceIds(owner.enrolled)).toEqual([]);
  });

  it("reports that no verification push was sent when the APNs sender is unavailable", async () => {
    const owner = await enrollNewDevice();

    const response = await putDevice(createApp(), owner, { apnsToken: newApnsToken() });

    expect(await response.json()).toMatchObject({ verified: false, verification_sent: false });
  });

  it("limits verification pushes across accounts for the same token without blocking registration", async () => {
    const { app, pushes } = appWithPushes();
    const apnsToken = newApnsToken();
    await expectLimitReached(10, async () => {
      const response = await putDevice(app, await enrollNewDevice(), { apnsToken });
      expect(response.status).toBe(200);
      return (await response.json<DeviceResult>()).verification_sent ? "passed" : "limited";
    });
    expect(pushes.length).toBeGreaterThanOrEqual(10);
  });
});

describe("Device registration abuse and rate limits", () => {
  it("prevents concurrent registrations on one installation from verifying another user's token", async () => {
    const { app, pushes } = appWithPushes();
    const victim = await enrollNewDevice();
    const victimToken = newApnsToken();
    await putDevice(app, victim, { apnsToken: victimToken });
    await confirm(app, victim.enrolled, pushes[0]?.code ?? "");
    const victimDevices = await activeDeviceIds(victim.enrolled);
    // Timing determines how these requests interleave. The database test in
    // test/db/devices.test.ts for recording attempts only against the current unverified token
    // covers this invariant deterministically.

    // Use a new attacker installation per round to avoid accumulating registrations toward its
    // limit.
    for (let round = 0; round < 3; round++) {
      const attacker = await enrollNewDevice();
      const attackerToken = newApnsToken();
      // Sign both requests in advance and send them on the same tick so device updates can
      // interleave with verification writes.
      const signedPut = async (input: DeviceInput) => {
        const challenge = await issueTestChallenge("device");
        const signature = await attacker.device.sign(
          deviceMessage(challenge, attacker.enrolled.installation_id, {
            apnsEnvironment: "sandbox",
            topic: TOPIC,
            apnsToken: input.apnsToken,
            enabled: input.enabled,
          }),
        );
        return () => putDevice(app, attacker, input, { challenge, signature });
      };
      const requests = [
        await signedPut({ apnsToken: attackerToken, enabled: false }),
        await signedPut({ apnsToken: victimToken }),
      ];
      const sent = pushes.length;
      const responses = await Promise.all(requests.map((send) => send()));
      expect(responses.map((response) => response.status)).toEqual([200, 200]);
      // The attacker can only return a code received on attackerToken. Submit it as soon as it
      // arrives.
      for (const push of pushes.slice(sent).filter((push) => push.apnsToken === attackerToken)) {
        await confirm(app, attacker.enrolled, push.code);
      }
      expect(await activeDeviceIds(victim.enrolled), `round ${round}`).toEqual(victimDevices);
    }
  });

  it("withholds delivery until reverified after changing environments and sends the push to the new environment", async () => {
    const { app, pushes } = appWithPushes();
    const owner = await enrollNewDevice();
    const apnsToken = newApnsToken();
    await putDevice(app, owner, { apnsToken });
    await confirm(app, owner.enrolled, pushes[0]?.code ?? "");

    const switched = await (
      await putDevice(app, owner, { apnsToken, apnsEnvironment: "production" })
    ).json<DeviceResult>();

    expect(switched).toMatchObject({ verified: false, verification_sent: true });
    expect(pushes[1]?.apnsEnvironment).toBe("production");
    expect(await activeDeviceIds(owner.enrolled)).toEqual([]);
  });

  it("keeps plaintext codes out of verification records", async () => {
    const { app, pushes } = appWithPushes();
    const owner = await enrollNewDevice();
    await putDevice(app, owner, { apnsToken: newApnsToken() });
    const code = pushes[0]?.code ?? "";

    const rows = await env.DB.prepare("SELECT * FROM device_verifications").all();

    expect(JSON.stringify(rows.results)).not.toContain(code.slice(4));
  });

  it("allows the original owner's pending code to work after someone else registers the same token", async () => {
    const { app, pushes } = appWithPushes();
    const owner = await enrollNewDevice();
    const other = await enrollNewDevice();
    const apnsToken = newApnsToken();
    await putDevice(app, owner, { apnsToken });
    const ownerCode = pushes[0]?.code ?? "";

    await putDevice(app, other, { apnsToken });

    expect((await confirm(app, owner.enrolled, ownerCode)).status).toBe(200);
  });

  it("counts registrations per installation after verifying the signature", async () => {
    const { app } = appWithPushes();
    const owner = await enrollNewDevice();
    const apnsToken = newApnsToken();
    for (let attempt = 0; attempt < 5; attempt++) {
      await expectProblem(
        await putDevice(app, owner, { apnsToken }, { signer: await newDeviceKey() }),
        401,
      );
    }
    await expectLimitReached(5, async () =>
      outcomeOf((await putDevice(app, owner, { apnsToken })).status, 200),
    );
  });

  it("counts attempts per session so incorrect codes in other sessions cannot block the owner", async () => {
    const { app, pushes } = appWithPushes();
    const owner = await enrollNewDevice();
    await putDevice(app, owner, { apnsToken: newApnsToken() });
    const leaked = owner.enrolled;
    await expectLimitReached(5, async () =>
      outcomeOf((await confirm(app, leaked, `tsv_${"A".repeat(43)}`)).status, 422),
    );

    const challenge = await issueTestChallenge("session");
    const sessionResponse = await call("POST", "/v1/sessions", {
      body: {
        installation_id: owner.enrolled.installation_id,
        challenge,
        signature: await owner.device.sign(
          sessionMessage(challenge, owner.enrolled.installation_id),
        ),
      },
    });
    const { session } = await sessionResponse.json<{ session: { token: string } }>();

    expect(
      (
        await confirm(
          app,
          { ...owner.enrolled, session: { ...owner.enrolled.session, token: session.token } },
          pushes[0]?.code ?? "",
        )
      ).status,
    ).toBe(200);
  });

  it("signs enabled and rejects a value that differs from the signed setting", async () => {
    const { app } = appWithPushes();
    const owner = await enrollNewDevice();
    const apnsToken = newApnsToken();
    const challenge = await issueTestChallenge("device");
    const signature = await owner.device.sign(
      deviceMessage(challenge, owner.enrolled.installation_id, {
        apnsEnvironment: "sandbox",
        topic: TOPIC,
        apnsToken,
        enabled: true,
      }),
    );

    await expectProblem(
      await putDevice(app, owner, { apnsToken, enabled: false }, { challenge, signature }),
      401,
    );
  });
});

describe("Device verification push quota", () => {
  it("preserves a delivered code on owner re-registration even when the token's push quota is exhausted", async () => {
    const { app, pushes } = appWithPushes();
    const owner = await enrollNewDevice();
    const apnsToken = newApnsToken();
    await putDevice(app, owner, { apnsToken });
    const delivered = pushes[0]?.code ?? "";
    await expectLimitReached(9, async () => {
      const response = await putDevice(app, await enrollNewDevice(), { apnsToken });
      return (await response.json<DeviceResult>()).verification_sent ? "passed" : "limited";
    });

    const again = await (await putDevice(app, owner, { apnsToken })).json<DeviceResult>();

    // Once the quota resets, send a fresh code and use it for verification.
    const code = again.verification_sent ? (pushes.at(-1)?.code ?? "") : delivered;
    expect((await confirm(app, owner.enrolled, code)).status).toBe(200);
  });
});

describe("Stopping device notifications", () => {
  it("removes a paused device from delivery, preserves the pause on re-registration, and resumes with enabled set to true", async () => {
    const { app, pushes } = appWithPushes();
    const owner = await enrollNewDevice();
    const apnsToken = newApnsToken();
    await putDevice(app, owner, { apnsToken });
    await confirm(app, owner.enrolled, pushes[0]?.code ?? "");
    const path = `/v1/devices/${owner.enrolled.installation_id}`;

    expect((await request(app, "DELETE", path, owner.enrolled.session.token)).status).toBe(204);
    expect(await activeDeviceIds(owner.enrolled)).toEqual([]);

    expect(await (await putDevice(app, owner, { apnsToken })).json()).toMatchObject({
      state: "disabled_by_user",
    });
    expect(await (await putDevice(app, owner, { apnsToken, enabled: true })).json()).toMatchObject({
      state: "active",
      verified: true,
    });
    expect(await activeDeviceIds(owner.enrolled)).toHaveLength(1);
  });

  it("counts stop requests per installation", async () => {
    const { app } = appWithPushes();
    const owner = await enrollNewDevice();
    await putDevice(app, owner, { apnsToken: newApnsToken() });
    const path = `/v1/devices/${owner.enrolled.installation_id}`;

    await expectLimitReached(5, async () =>
      outcomeOf((await request(app, "DELETE", path, owner.enrolled.session.token)).status, 204),
    );
  });

  it("requires both a device and a session to stop notifications", async () => {
    const { app } = appWithPushes();
    const owner = await enrollNewDevice();
    const path = `/v1/devices/${owner.enrolled.installation_id}`;

    await expectProblem(await request(app, "DELETE", path, owner.enrolled.session.token), 404);
    await expectProblem(await request(app, "DELETE", path, undefined), 401);
  });
});
