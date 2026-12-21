import { createExecutionContext, createMessageBatch, getQueueResult } from "cloudflare:test";
import { env } from "cloudflare:workers";
import {
  createDb,
  deleteAccountFromInstallation,
  disableDeviceByUser,
  listActiveDevices,
  registerDeviceToken,
  revokeInstallation,
  revokeRelayCredential,
} from "@notification-service/db";
import { describe, expect, it, vi } from "vitest";
import { ApnsPushGateway, retryDelay } from "../src/apns/gateway";
import {
  NotificationRouteID,
  notificationPayload,
  type OutgoingNotification,
  type RelayEvent,
} from "../src/notifications/payload";
import type { PushTarget } from "../src/notifications/push";
import { loadDeviceTokenKeys, sealDeviceToken } from "../src/security/device-token";
import { consumedChallenge, newAccount, TOPIC, verifyDevice } from "./db/helpers";
import { signingConfiguration } from "./helpers/apns";

async function accountWithDevice(topic = TOPIC) {
  const db = createDb(env.DB);
  const owner = await newAccount(db);
  if (!owner.created) throw new Error("new account expected");
  const token = Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
  const sealed = await sealDeviceToken(await loadDeviceTokenKeys(env), token, {
    installationId: owner.installationId,
    apnsEnvironment: "sandbox",
    topic,
  });
  const registered = await registerDeviceToken(db, {
    ...owner,
    apnsTokenCiphertext: sealed.ciphertext,
    tokenFingerprint: sealed.fingerprint,
    apnsEnvironment: "sandbox",
    topic,
    challenge: consumedChallenge(),
  });
  if (registered.kind !== "registered") throw new Error("registration failed");
  expect(await verifyDevice(db, owner, registered.deviceId)).toBe(true);
  return {
    owner,
    target: {
      accountId: owner.accountId,
      authority: { kind: "relay", credentialId: owner.relayCredentialId },
      registrationCiphertext: sealed.ciphertext,
      deviceId: registered.deviceId,
      tokenFingerprint: sealed.fingerprint,
      apnsToken: token,
      apnsEnvironment: "sandbox" as const,
      topic,
    } satisfies PushTarget,
  };
}

function notification(event: Partial<RelayEvent> = {}) {
  return {
    eventKey: "a".repeat(43),
    payload: notificationPayload({
      eventId: "test",
      type: "follow",
      routeId: NotificationRouteID.parse(crypto.randomUUID()),
      ...event,
    }),
  };
}

function installationTest(): OutgoingNotification {
  return {
    eventKey: "a".repeat(43),
    payload: {
      aps: { alert: { "loc-key": "You have a new notification." }, sound: "default" },
      event_type: "test",
    },
  };
}

async function setup(status = 503) {
  const config = await signingConfiguration();
  const jobs: unknown[] = [];
  const delays: (number | undefined)[] = [];
  const requests: RequestInit[] = [];
  let responseStatus = status;
  let now = Date.now();
  const send = vi.fn<typeof fetch>(async (_url, init) => {
    if (init) requests.push(init);
    return responseStatus === 200
      ? new Response()
      : new Response(
          JSON.stringify({
            reason: responseStatus === 410 ? "Unregistered" : "anything",
            timestamp: Date.now(),
          }),
          { status: responseStatus },
        );
  });
  const gateway = new ApnsPushGateway(
    { ...env, APNS_PROVIDER_KEYS: config.json },
    {
      send,
      now: () => now,
      queue: {
        async send(body, options) {
          jobs.push(body);
          delays.push(options?.delaySeconds);
          return { metadata: { metrics: { backlogCount: 1, backlogBytes: 100 } } };
        },
      },
    },
  );
  return {
    gateway,
    jobs,
    delays,
    send,
    requests,
    setStatus: (s: number) => {
      responseStatus = s;
    },
    advance: (ms: number) => {
      now += ms;
    },
  };
}

async function consume(gateway: ApnsPushGateway, body: unknown, attempts = 1) {
  const id = crypto.randomUUID();
  const batch = createMessageBatch("notification-apns-retries", [
    { id, timestamp: new Date(), attempts, body },
  ]);
  const retry = batch.messages[0] === undefined ? undefined : vi.spyOn(batch.messages[0], "retry");
  const ctx = createExecutionContext();
  await gateway.consume(batch);
  return { id, retry, result: await getQueueResult(batch, ctx) };
}

describe("Delayed APNs retries", () => {
  it.each([
    ["com.twitter-studio.Tweetbot", TOPIC],
    [TOPIC, `${TOPIC},com.example.Other`],
    [TOPIC, ` ${TOPIC}`],
  ])("drops retries for topic %j with APNS_TOPICS=%j", async (topic, configuredTopic) => {
    const { target } = await accountWithDevice(topic);
    const { configuration } = await signingConfiguration();
    const send = vi.fn<typeof fetch>();
    const gateway = new ApnsPushGateway(
      {
        ...env,
        APNS_TOPICS: configuredTopic,
        APNS_PROVIDER_KEYS: JSON.stringify([{ ...configuration, topic }]),
      },
      { send },
    );
    const { id, result } = await consume(gateway, {
      ...notification(),
      accountId: target.accountId,
      authority: target.authority,
      deviceId: target.deviceId,
      fingerprint: target.tokenFingerprint,
      environment: target.apnsEnvironment,
      topic,
      apnsId: crypto.randomUUID(),
      expiresAt: Date.now() + 60_000,
    });
    expect(result.explicitAcks).toEqual([id]);
    expect(send).not.toHaveBeenCalled();
  });

  it("retries a notification with an author and excerpt from the queue", async () => {
    const account = await accountWithDevice();
    const test = await setup(429);
    const outgoing = notification({
      eventId: "preview",
      type: "reply",
      postId: "123",
      preview: { author: "example", excerpt: "Sample tweet" },
    });
    expect(
      await test.gateway.push(account.target, outgoing, {
        signal: new AbortController().signal,
      }),
    ).toEqual({ kind: "queued" });
    await consume(test.gateway, test.jobs[0], 1);
    expect(test.send).toHaveBeenCalledTimes(2);
    for (const [, init] of test.send.mock.calls) {
      expect(JSON.parse(String(init?.body))).toEqual(outgoing.payload);
    }
  });
  it("retries a sender with a display name and avatar from the queue", async () => {
    const account = await accountWithDevice();
    const test = await setup(429);
    const outgoing = notification({
      eventId: "preview",
      type: "like",
      postId: "123",
      preview: {
        author: "example",
        excerpt: "Sample tweet",
        author_name: "Example Name",
        author_image: "https://pbs.twimg.com/profile_images/1/example_normal.jpg",
      },
    });
    expect(
      await test.gateway.push(account.target, outgoing, { signal: new AbortController().signal }),
    ).toEqual({ kind: "queued" });
    await consume(test.gateway, test.jobs[0], 1);
    expect(test.send).toHaveBeenCalledTimes(2);
    const [, retried] = test.send.mock.calls[1] ?? [];
    expect(JSON.parse(String(retried?.body))).toEqual(outgoing.payload);
  });

  it.each([
    [
      "both an actor and encrypted DM",
      { dm_preview: { event_id: `x2_${"A".repeat(43)}`, sealed: "A".repeat(40) } },
    ],
    [
      "an actor without mutable-content",
      { aps: { alert: { title: "@example", body: "Test" }, sound: "default" } },
    ],
    [
      "a title username that differs from the actor",
      { aps: { alert: { title: "@other", body: "Test" }, sound: "default", "mutable-content": 1 } },
    ],
    ["a missing route", { route_id: undefined }],
    ["an invalid route", { route_id: "12345" }],
    ["a post preview on a follow", { event_type: "follow", post_id: undefined }],
    ["an actor on a test notification", { event_type: "test", post_id: undefined }],
    ["mutable-content without an actor or ciphertext", { actor: undefined }],
  ])("skips retrying jobs with %s", async (_name, change) => {
    const account = await accountWithDevice();
    const test = await setup(429);
    const outgoing = notification({
      eventId: "preview",
      type: "like",
      postId: "123",
      preview: { author: "example", excerpt: "Test" },
    });
    await test.gateway.push(account.target, outgoing, { signal: new AbortController().signal });
    const job = JSON.parse(JSON.stringify(test.jobs[0]));
    job.payload = JSON.parse(JSON.stringify({ ...job.payload, ...change }));
    const { id, result } = await consume(test.gateway, job);
    expect(result.explicitAcks).toEqual([id]);
    expect(test.send).toHaveBeenCalledTimes(1);
  });

  it.each([
    { username: "ExampleUser" },
    { username: "ExampleUser", name: "Display name" },
    { username: "ExampleUser", image: "https://pbs.twimg.com/profile_images/1/example.jpg" },
    {
      username: "ExampleUser",
      name: "Display name",
      image: "https://pbs.twimg.com/profile_images/1/example.jpg",
    },
  ])("retries follower details from the queue (%o)", async (follower) => {
    const account = await accountWithDevice();
    const test = await setup(429);
    const outgoing = notification({
      eventId: "follow",
      type: "follow",
      follower,
    });
    expect(
      await test.gateway.push(account.target, outgoing, { signal: new AbortController().signal }),
    ).toEqual({ kind: "queued" });
    await consume(test.gateway, test.jobs[0], 1);
    expect(test.send).toHaveBeenCalledTimes(2);
    const [, retried] = test.send.mock.calls[1] ?? [];
    expect(JSON.parse(String(retried?.body))).toEqual(outgoing.payload);
  });

  it.each([
    ["a missing route", { route_id: undefined }],
    ["a missing username", { follower_username: undefined }],
    ["a username case mismatch", { follower_username: "exampleuser" }],
    ["an actor with only a username", { actor: { username: "ExampleUser" } }],
    [
      "a display name with control characters",
      { actor: { username: "ExampleUser", name: "A\u202eB" } },
    ],
    [
      "an untrusted image host",
      { actor: { username: "ExampleUser", image: "https://example.com/a" } },
    ],
    ["a post ID", { post_id: "123" }],
    [
      "encrypted DM content",
      { dm_preview: { event_id: `x2_${"A".repeat(43)}`, sealed: "A".repeat(40) } },
    ],
    [
      "no extension invocation",
      { aps: { alert: { "loc-key": "You have a new notification." }, sound: "default" } },
    ],
  ])("skips queued follow notifications with %s", async (_name, change) => {
    const account = await accountWithDevice();
    const test = await setup(429);
    const outgoing = notification({
      eventId: "follow",
      type: "follow",
      follower: { username: "ExampleUser", name: "Display name" },
    });
    await test.gateway.push(account.target, outgoing, { signal: new AbortController().signal });
    const job = JSON.parse(JSON.stringify(test.jobs[0]));
    job.payload = JSON.parse(JSON.stringify({ ...job.payload, ...change }));
    const { id, result } = await consume(test.gateway, job);
    expect(result.explicitAcks).toEqual([id]);
    expect(test.send).toHaveBeenCalledTimes(1);
  });

  it("retries encrypted DM content and fixed text from the queue", async () => {
    const account = await accountWithDevice();
    const test = await setup(429);
    const outgoing = notification({
      eventId: `x2_${"A".repeat(43)}`,
      type: "dm",
      sealedDmPreview: "A".repeat(40),
    });
    expect(
      await test.gateway.push(account.target, outgoing, {
        signal: new AbortController().signal,
      }),
    ).toEqual({ kind: "queued" });
    await consume(test.gateway, test.jobs[0], 1);
    expect(test.send).toHaveBeenCalledTimes(2);
    for (const [, init] of test.send.mock.calls) {
      expect(JSON.parse(String(init?.body))).toEqual(outgoing.payload);
    }
  });

  it.each([429, 503])(
    "records automatic enqueue, retry, and exhaustion for %s without identifiers",
    async (status) => {
      const account = await accountWithDevice();
      const test = await setup(status);
      const info = vi.spyOn(console, "info").mockImplementation(() => {});
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        expect(
          await test.gateway.push(account.target, notification(), {
            signal: new AbortController().signal,
          }),
        ).toEqual({ kind: "queued" });
        await consume(test.gateway, test.jobs[0], 1);
        const last = await consume(test.gateway, test.jobs[0], 2);
        expect(last.result.explicitAcks).toEqual([last.id]);
        expect(test.send).toHaveBeenCalledTimes(3);
        expect(info.mock.calls).toContainEqual([
          expect.objectContaining({ event: "delivery_retry", stage: "queued", attempt: 1 }),
        ]);
        expect(info.mock.calls).toContainEqual([
          expect.objectContaining({ event: "delivery_retry", stage: "requeued", attempt: 2 }),
        ]);
        expect(info.mock.calls.filter(([entry]) => entry.event === "apns_response")).toHaveLength(
          3,
        );
        expect(JSON.stringify(error.mock.calls)).toContain("apns_delivery_exhausted");
        const logs = JSON.stringify([...info.mock.calls, ...error.mock.calls]);
        for (const secret of [
          account.target.apnsToken,
          account.target.registrationCiphertext,
          account.target.tokenFingerprint,
          account.target.accountId,
          account.target.deviceId,
        ])
          expect(logs).not.toContain(secret);
      } finally {
        info.mockRestore();
        error.mockRestore();
      }
    },
  );
  it("discards an installation test payload queued under relay authority", async () => {
    const { target } = await accountWithDevice();
    const test = await setup();
    await test.gateway.push(target, notification(), { signal: new AbortController().signal });
    const job = JSON.parse(JSON.stringify(test.jobs[0]));
    job.payload = installationTest().payload;
    const { id, result } = await consume(test.gateway, job);
    expect(result.explicitAcks).toEqual([id]);
    expect(result.retryMessages).toEqual([]);
    expect(test.send).toHaveBeenCalledTimes(1);
  });

  it("honors installation revocation but ignores relay credential revocation for test retries", async () => {
    const account = await accountWithDevice();
    const test = await setup();
    const target: PushTarget = {
      ...account.target,
      authority: { kind: "installation", installationId: account.owner.installationId },
    };
    await test.gateway.push(target, installationTest(), { signal: new AbortController().signal });
    await revokeRelayCredential(createDb(env.DB), {
      accountId: account.owner.accountId,
      credentialId: account.owner.relayCredentialId,
    });
    test.setStatus(200);
    await consume(test.gateway, test.jobs[0]);
    expect(test.send).toHaveBeenCalledTimes(2);
    await revokeInstallation(createDb(env.DB), account.owner);
    await consume(test.gateway, test.jobs[0]);
    expect(test.send).toHaveBeenCalledTimes(2);
  });
  it("rejects retries based on another account's installation", async () => {
    const account = await accountWithDevice();
    const other = await accountWithDevice();
    const test = await setup();
    const target: PushTarget = {
      ...account.target,
      authority: { kind: "installation", installationId: other.owner.installationId },
    };
    await test.gateway.push(target, installationTest(), { signal: new AbortController().signal });
    test.setStatus(200);
    const { id, result } = await consume(test.gateway, test.jobs[0]);
    expect(result.explicitAcks).toEqual([id]);
    expect(test.send).toHaveBeenCalledTimes(1);
  });

  it.each(["relay", "installation"] as const)(
    "acknowledges %s retries accepted before deletion without delivering after deletion",
    async (kind) => {
      const account = await accountWithDevice();
      const test = await setup();
      const target: PushTarget = {
        ...account.target,
        authority:
          kind === "relay"
            ? account.target.authority
            : { kind, installationId: account.owner.installationId },
      };
      const outgoing = kind === "installation" ? installationTest() : notification();
      expect(
        await test.gateway.push(target, outgoing, { signal: new AbortController().signal }),
      ).toEqual({ kind: "queued" });
      expect(test.jobs).toHaveLength(1);
      expect(
        await deleteAccountFromInstallation(createDb(env.DB), {
          ...account.owner,
          challenge: consumedChallenge(),
        }),
      ).toBe(true);
      test.setStatus(200);
      test.advance(990_000);
      const info = vi.spyOn(console, "info");
      try {
        const { id, result } = await consume(test.gateway, test.jobs[0]);
        expect(result.explicitAcks).toEqual([id]);
        expect(result.retryMessages).toEqual([]);
        expect(test.send).toHaveBeenCalledTimes(1);
        expect(info).toHaveBeenCalledWith({ event: "delivery_discarded", reason: "unauthorized" });
      } finally {
        info.mockRestore();
      }
    },
  );

  it("queues only transient failures, omits plaintext tokens and signing keys, and preserves IDs and in-app routes on retry", async () => {
    const account = await accountWithDevice();
    const test = await setup();
    const routeId = NotificationRouteID.parse(crypto.randomUUID());
    const outgoing = notification({ routeId });
    expect(
      await test.gateway.push(account.target, outgoing, {
        signal: new AbortController().signal,
      }),
    ).toEqual({ kind: "queued" });
    expect(test.jobs).toHaveLength(1);
    expect(test.delays[0]).toBeGreaterThanOrEqual(900);
    expect(test.delays[0]).toBeLessThan(990);
    expect(JSON.stringify(test.jobs)).not.toContain(account.target.apnsToken);
    expect(JSON.stringify(test.jobs)).not.toContain("PRIVATE KEY");
    test.setStatus(200);
    test.advance(900_000);
    const { id, result } = await consume(test.gateway, test.jobs[0]);
    expect(result.explicitAcks).toEqual([id]);
    expect(test.send).toHaveBeenCalledTimes(2);
    expect(new Headers(test.requests[0]?.headers).get("apns-id")).toBe(
      new Headers(test.requests[1]?.headers).get("apns-id"),
    );
    expect(new Headers(test.requests[1]?.headers).get("apns-collapse-id")).toBe(outgoing.eventKey);
    for (const request of test.requests) {
      expect(await new Response(request.body).json()).toMatchObject({ route_id: routeId });
    }
  });

  it("waits at least 15 minutes after a second 5xx and caps attempts at three including the first", async () => {
    const account = await accountWithDevice();
    const test = await setup();
    await test.gateway.push(account.target, notification(), {
      signal: new AbortController().signal,
    });
    const first = await consume(test.gateway, test.jobs[0], 1);
    expect(first.result.retryMessages).toEqual([{ msgId: first.id }]);
    expect(first.retry?.mock.calls[0]?.[0]?.delaySeconds).toBeGreaterThanOrEqual(1800);
    const last = await consume(test.gateway, test.jobs[0], 2);
    expect(last.result.retryMessages).toEqual([]);
    expect(last.result.explicitAcks).toEqual([last.id]);
    expect(test.send).toHaveBeenCalledTimes(3);
  });

  it.each([
    "disabled",
    "revoked",
    "credential_revoked",
    "rotated",
    "wrong_account",
    "expired",
    "invalid_job",
  ] as const)("skips retries for %s jobs", async (change) => {
    const account = await accountWithDevice();
    const test = await setup();
    await test.gateway.push(account.target, notification(), {
      signal: new AbortController().signal,
    });
    const db = createDb(env.DB);
    let job = test.jobs[0];
    if (change === "disabled")
      await disableDeviceByUser(db, {
        accountId: account.owner.accountId,
        deviceId: account.target.deviceId,
      });
    if (change === "credential_revoked")
      await revokeRelayCredential(db, {
        accountId: account.owner.accountId,
        credentialId: account.owner.relayCredentialId,
      });
    if (change === "revoked") await revokeInstallation(db, account.owner);
    if (change === "rotated") {
      const sealed = await sealDeviceToken(await loadDeviceTokenKeys(env), "01".repeat(32), {
        installationId: account.owner.installationId,
        apnsEnvironment: "sandbox",
        topic: TOPIC,
      });
      await registerDeviceToken(db, {
        ...account.owner,
        apnsTokenCiphertext: sealed.ciphertext,
        tokenFingerprint: sealed.fingerprint,
        apnsEnvironment: "sandbox",
        topic: TOPIC,
        challenge: consumedChallenge(),
      });
      await verifyDevice(db, account.owner, account.target.deviceId);
    }
    if (change === "wrong_account")
      job = { ...JSON.parse(JSON.stringify(job)), accountId: crypto.randomUUID() };
    if (change === "expired") test.advance(3600_001);
    if (change === "invalid_job") job = { token: "do-not-send" };
    const { id, result } = await consume(test.gateway, job);
    expect(result.explicitAcks).toEqual([id]);
    expect(test.send).toHaveBeenCalledTimes(1);
  });

  it("checks the fingerprint before disabling a device after a 410 on retry", async () => {
    const account = await accountWithDevice();
    const test = await setup();
    await test.gateway.push(account.target, notification(), {
      signal: new AbortController().signal,
    });
    test.setStatus(410);
    await consume(test.gateway, test.jobs[0]);
    expect(await listActiveDevices(createDb(env.DB), account.owner.accountId)).toEqual([]);
  });

  it.each([200, 403, 410])("keeps %i out of the queue", async (status) => {
    const account = await accountWithDevice();
    const test = await setup(status);
    await test.gateway.push(account.target, notification(), {
      signal: new AbortController().signal,
    });
    expect(test.jobs).toEqual([]);
  });

  it("includes the ownership code only in a background push and keeps it out of the queue", async () => {
    const account = await accountWithDevice();
    const test = await setup(200);
    expect(
      await test.gateway.sendDeviceVerification({
        ...account.target,
        code: "test-verification-code",
      }),
    ).toBe(true);
    const headers = new Headers(test.requests[0]?.headers);
    expect(headers.get("apns-push-type")).toBe("background");
    expect(headers.get("apns-priority")).toBe("5");
    expect(JSON.parse(String(test.requests[0]?.body))).toEqual({
      aps: { "content-available": 1 },
      verification: { device_id: account.target.deviceId, code: "test-verification-code" },
    });
    test.setStatus(503);
    expect(await test.gateway.sendDeviceVerification({ ...account.target, code: "new-code" })).toBe(
      false,
    );
    expect(test.jobs).toEqual([]);
  });

  it("adds 0–10% jitter to exponential backoff and caps the base delay at 30 minutes", () => {
    expect(retryDelay(900, 1, () => 0)).toBe(900);
    expect(retryDelay(900, 2, () => 0.5)).toBe(1890);
    expect(retryDelay(900, 10, () => 0.5)).toBe(1890);
  });
  it.each(["old_timestamp", "new_registration"] as const)(
    "keeps a newer registration active on a 410 with %s",
    async (scenario) => {
      const account = await accountWithDevice();
      const test = await setup();
      await test.gateway.push(account.target, notification(), {
        signal: new AbortController().signal,
      });
      test.send.mockImplementationOnce(async () => {
        if (scenario === "new_registration") {
          const sealed = await sealDeviceToken(
            await loadDeviceTokenKeys(env),
            account.target.apnsToken,
            {
              installationId: account.owner.installationId,
              apnsEnvironment: "sandbox",
              topic: TOPIC,
            },
          );
          await registerDeviceToken(createDb(env.DB), {
            ...account.owner,
            apnsTokenCiphertext: sealed.ciphertext,
            tokenFingerprint: sealed.fingerprint,
            apnsEnvironment: "sandbox",
            topic: TOPIC,
            challenge: consumedChallenge(),
          });
          await verifyDevice(createDb(env.DB), account.owner, account.target.deviceId);
        }
        return new Response(
          JSON.stringify({
            reason: "Unregistered",
            timestamp: scenario === "old_timestamp" ? Date.now() - 3600_000 : Date.now() + 1000,
          }),
          { status: 410 },
        );
      });
      await consume(test.gateway, test.jobs[0]);
      expect(await listActiveDevices(createDb(env.DB), account.owner.accountId)).toHaveLength(1);
    },
  );
});
