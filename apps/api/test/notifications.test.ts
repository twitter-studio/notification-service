import { env } from "cloudflare:workers";
import {
  beginEvent,
  createDb,
  listActiveDevices,
  registerDeviceToken,
  revokeRelayCredential,
} from "@notification-service/db";
import { describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app";
import {
  eventKeyOf,
  NotificationRouteID,
  notificationPayload,
  type OutgoingNotification,
} from "../src/notifications/payload";
import type { PushOutcome, PushTarget } from "../src/notifications/push";
import { MAX_EVENT_AGE_MS, MAX_EVENTS_PER_DAY } from "../src/routes/notifications";
import { loadDeviceTokenKeys, sealDeviceToken } from "../src/security/device-token";
import { consumedChallenge, TOPIC, verifyDevice } from "./db/helpers";
import { type Enrolled, enrollNewDevice, expectProblem } from "./helpers/api";
import { jsonHeaders } from "./helpers/http";
import { expectLimitReached, outcomeOf } from "./helpers/rate-limit";

type Sent = { target: PushTarget; notification: OutgoingNotification; signal: AbortSignal };

async function keyOf(accountId: string, eventId: string): Promise<string> {
  return eventKeyOf(await loadDeviceTokenKeys(env), accountId, eventId);
}

/**
 * Test app that records notifications without sending. Set `outcome` to control the sender's
 * result.
 */
function appWithPush(outcome: () => Promise<PushOutcome["kind"]> = async () => "sent") {
  const sent: Sent[] = [];
  const app = createApp({
    push: async (target, notification, { signal }) => {
      sent.push({ target, notification, signal });
      const kind = await outcome();
      return kind === "invalid_token" ? { kind, invalidatedBefore: Date.now() } : { kind };
    },
  });
  return { app, sent };
}

function newApnsToken(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

/** Account with a registered device and verified token ownership. */
async function accountWithDevice(topic = TOPIC) {
  const { enrolled } = await enrollNewDevice();
  const apnsToken = newApnsToken();
  const sealed = await sealDeviceToken(await loadDeviceTokenKeys(env), apnsToken, {
    installationId: enrolled.installation_id,
    apnsEnvironment: "sandbox",
    topic,
  });
  const db = createDb(env.DB);
  const owner = { accountId: enrolled.account_id, installationId: enrolled.installation_id };
  const registered = await registerDeviceToken(db, {
    ...owner,
    apnsTokenCiphertext: sealed.ciphertext,
    tokenFingerprint: sealed.fingerprint,
    apnsEnvironment: "sandbox",
    topic,
    challenge: consumedChallenge(),
  });
  if (registered.kind !== "registered") throw new Error("device was not registered");
  expect(await verifyDevice(db, owner, registered.deviceId)).toBe(true);
  return { enrolled, apnsToken, deviceId: registered.deviceId };
}

function newEvent(overrides: Record<string, unknown> = {}) {
  return {
    event_id: `event-${crypto.randomUUID()}`,
    type: "mention",
    route_id: crypto.randomUUID(),
    post_id: "1234567890123456789",
    occurred_at: new Date().toISOString(),
    ...overrides,
  };
}

async function relay(
  app: ReturnType<typeof createApp>,
  secret: string | undefined,
  body: unknown,
  configuredTopic: string = env.APNS_TOPICS,
) {
  const headers = jsonHeaders();
  if (secret !== undefined) headers.Authorization = `Bearer ${secret}`;
  return app.request(
    "https://notification.test/v1/notifications",
    { method: "POST", headers, body: JSON.stringify(body) },
    { ...env, APNS_TOPICS: configuredTopic },
  );
}

describe("Relay intake", () => {
  it.each([
    ["com.twitter-studio.Tweetbot", TOPIC],
    [TOPIC, `${TOPIC},com.example.Other`],
    [TOPIC, ` ${TOPIC}`],
  ])(
    "skips relay and test notifications for topic %j with APNS_TOPICS=%j",
    async (topic, configuredTopic) => {
      const { app, sent } = appWithPush();
      const { enrolled } = await accountWithDevice(topic);
      expect((await relay(app, enrolled.relay_secret, newEvent(), configuredTopic)).status).toBe(
        202,
      );
      const response = await app.request(
        "https://notification.test/v1/notifications/test",
        {
          method: "POST",
          headers: { ...jsonHeaders(), Authorization: `Bearer ${enrolled.session.token}` },
          body: "{}",
        },
        { ...env, APNS_TOPICS: configuredTopic },
      );
      expect(response.status).toBe(409);
      expect(sent).toHaveLength(0);
    },
  );

  it.each(["mention", "reply", "quote", "retweet", "like"])(
    "sends %s previews only to devices associated with the credential",
    async (type) => {
      const { app, sent } = appWithPush();
      const recipient = await accountWithDevice();
      await accountWithDevice();
      const preview = { author: "example", excerpt: "Sample tweet" };
      const routeID = crypto.randomUUID();
      const event = newEvent({ type, preview, route_id: routeID });

      expect((await relay(app, recipient.enrolled.relay_secret, event)).status).toBe(202);
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({
        target: { apnsToken: recipient.apnsToken },
        notification: {
          payload: {
            aps: { alert: { title: "@example", body: preview.excerpt }, "mutable-content": 1 },
            event_type: type,
            post_id: event.post_id,
            route_id: routeID,
            actor: { username: "example" },
          },
        },
      });
    },
  );

  it("relays a public account's display name and avatar as the extension's sender", async () => {
    const { app, sent } = appWithPush();
    const recipient = await accountWithDevice();
    const image = "https://pbs.twimg.com/profile_images/1/example_normal.jpg";
    const routeID = crypto.randomUUID();
    const event = newEvent({
      type: "like",
      preview: {
        author: "example",
        excerpt: "Sample tweet",
        author_name: "Example Name",
        author_image: image,
      },
      route_id: routeID,
    });
    const logs = ["log", "info", "warn", "error"].map((level) =>
      vi.spyOn(console, level as "log").mockImplementation(() => {}),
    );
    expect((await relay(app, recipient.enrolled.relay_secret, event)).status).toBe(202);
    expect(sent[0]?.notification.payload).toEqual({
      aps: {
        alert: { title: "@example", body: "Sample tweet" },
        sound: "default",
        "mutable-content": 1,
      },
      event_type: "like",
      post_id: event.post_id,
      route_id: routeID,
      actor: { username: "example", name: "Example Name", image },
    });
    const logged = JSON.stringify(logs.map((spy) => spy.mock.calls));
    for (const value of ["Example Name", image, "Sample tweet"])
      expect(logged).not.toContain(value);
  });

  it("fits the largest preview within the 4 KB APNs limit", () => {
    const payload = notificationPayload({
      eventId: "large",
      type: "reply",
      postId: "1234567890123456789",
      routeId: NotificationRouteID.parse(crypto.randomUUID()),
      preview: {
        author: "a".repeat(15),
        excerpt: "\u754c".repeat(280),
        author_name: "\u754c".repeat(100),
        author_image: `https://pbs.twimg.com/profile_images/${"1".repeat(19)}/${"a".repeat(470)}`,
      },
    });
    expect(new TextEncoder().encode(JSON.stringify(payload)).length).toBeLessThanOrEqual(4096);
  });

  it("accepts only encrypted DM content and relays it with fixed notification text", async () => {
    const { app, sent } = appWithPush();
    const recipient = await accountWithDevice();
    await accountWithDevice();
    const routeID = crypto.randomUUID();
    const sealed = "A".repeat(3400);
    const event = newEvent({
      event_id: `x2_${"A".repeat(43)}`,
      type: "dm",
      post_id: undefined,
      route_id: routeID,
      dm_preview: sealed,
    });
    expect(
      (await relay(app, recipient.enrolled.relay_secret, { ...event, type: "follow" })).status,
    ).toBe(422);
    expect(
      (
        await relay(app, recipient.enrolled.relay_secret, {
          ...event,
          dm_preview: "A".repeat(3401),
        })
      ).status,
    ).toBe(422);
    expect((await relay(app, recipient.enrolled.relay_secret, event)).status).toBe(202);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      target: { apnsToken: recipient.apnsToken },
      notification: {
        payload: {
          aps: {
            alert: { title: "Tweetbox", "loc-key": "You have a new direct message." },
            "mutable-content": 1,
          },
          event_type: "dm",
          route_id: routeID,
          dm_preview: { event_id: event.event_id, sealed },
        },
      },
    });
  });

  it.each([
    ["follow", { author: "example", excerpt: "preview" }],
    ["dm", { author: "example", excerpt: "preview" }],
    ["reply", { author: "other account", excerpt: "preview" }],
    ["mention", { author: "example", excerpt: "hello\u202eworld" }],
    ["reply", { author: "example", excerpt: "\u754c".repeat(281) }],
    ["like", { author: "example", excerpt: "preview", author_name: "Exa\u202emple" }],
    ["like", { author: "example", excerpt: "preview", author_name: "N".repeat(101) }],
    ["like", { author: "example", excerpt: "preview", author_name: " padded" }],
    [
      "retweet",
      {
        author: "example",
        excerpt: "preview",
        author_image: "http://pbs.twimg.com/profile_images/1/a.jpg",
      },
    ],
    [
      "retweet",
      {
        author: "example",
        excerpt: "preview",
        author_image: "https://example.com/profile_images/1/a.jpg",
      },
    ],
    [
      "retweet",
      { author: "example", excerpt: "preview", author_image: "https://pbs.twimg.com/media/a.jpg" },
    ],
    [
      "retweet",
      {
        author: "example",
        excerpt: "preview",
        author_image: "https://pbs.twimg.com/profile_images/1/a.jpg?name=large",
      },
    ],
    ["mention", { author: "example", excerpt: "preview", author_id: "123" }],
    ["like", { author: "example", excerpt: "preview", author_name: "Exa\u2028mple" }],
    ["like", { author: "example", excerpt: "line\u2029break" }],
    [
      "retweet",
      {
        author: "example",
        excerpt: "preview",
        author_image: "https://pbs.twimg.com/profile_images/1/a.jpg?",
      },
    ],
    [
      "retweet",
      {
        author: "example",
        excerpt: "preview",
        author_image: "https://pbs.twimg.com/profile_images/1/a.jpg#",
      },
    ],
  ])("skips %s notifications with invalid previews", async (type, preview) => {
    const { app, sent } = appWithPush();
    const recipient = await accountWithDevice();
    expect(
      (
        await relay(
          app,
          recipient.enrolled.relay_secret,
          newEvent({
            type,
            preview,
            ...(type === "follow" || type === "dm" ? { post_id: undefined } : {}),
          }),
        )
      ).status,
    ).toBe(422);
    expect(sent).toHaveLength(0);
  });
  it("sends a generic notification without content to the relay credential's account and returns 202", async () => {
    const { app, sent } = appWithPush();
    const alice = await accountWithDevice();
    const event = newEvent();

    const response = await relay(app, alice.enrolled.relay_secret, event);

    expect(response.status).toBe(202);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.json()).toEqual({ event_id: event.event_id, status: "accepted" });
    expect(sent).toHaveLength(1);
    expect(sent[0]?.target).toMatchObject({
      deviceId: alice.deviceId,
      apnsToken: alice.apnsToken,
      apnsEnvironment: "sandbox",
      topic: TOPIC,
    });
    expect(sent[0]?.notification).toEqual({
      eventKey: await keyOf(alice.enrolled.account_id, event.event_id),
      payload: {
        aps: { alert: { "loc-key": "You have a new notification." }, sound: "default" },
        event_type: "mention",
        route_id: event.route_id,
        post_id: "1234567890123456789",
      },
    });
  });

  it.each(["mention", "reply", "quote", "retweet", "like", "follow", "dm"])(
    "rejects %s without a valid route before delivery",
    async (type) => {
      const { app, sent } = appWithPush();
      const { enrolled } = await accountWithDevice();
      const event = newEvent({
        type,
        ...(type === "follow" || type === "dm" ? { post_id: undefined } : {}),
      });
      for (const route_id of [undefined, "12345"]) {
        await expectProblem(await relay(app, enrolled.relay_secret, { ...event, route_id }), 422);
      }
      expect(sent).toEqual([]);
      expect((await relay(app, enrolled.relay_secret, event)).status).toBe(202);
      expect(sent[0]?.notification.payload).toMatchObject({ route_id: event.route_id });
    },
  );

  it("sends fixed DM text with an account route and rejects plaintext and tweet IDs", async () => {
    const { app, sent } = appWithPush();
    const recipient = await accountWithDevice();
    const secret = recipient.enrolled.relay_secret;
    const { post_id, ...withoutPost } = newEvent({ type: "dm" });
    for (const invalid of [
      { ...withoutPost, post_id },
      { ...withoutPost, dm_excerpt: "private" },
    ])
      expect((await relay(app, secret, invalid)).status).toBe(422);
    expect((await relay(app, secret, withoutPost)).status).toBe(202);
    expect(sent.map(({ notification }) => notification.payload)).toEqual([
      {
        aps: { alert: { "loc-key": "You have a new direct message." }, sound: "default" },
        event_type: "dm",
        route_id: withoutPost.route_id,
      },
    ]);
  });

  it("forwards the in-app route without sending to another account identified by that route", async () => {
    const { app, sent } = appWithPush();
    const alice = await accountWithDevice();
    const bob = await accountWithDevice();

    const routeId = bob.enrolled.account_id;
    const response = await relay(app, alice.enrolled.relay_secret, newEvent({ route_id: routeId }));

    expect(response.status).toBe(202);
    expect(sent[0]?.notification.payload).toMatchObject({ route_id: routeId });
    expect(sent.map((item) => item.target.deviceId)).toEqual([alice.deviceId]);
    expect(sent.map((item) => item.target.deviceId)).not.toContain(bob.deviceId);
  });

  it("sends each event_id once per account and returns duplicate on retries", async () => {
    const { app, sent } = appWithPush();
    const alice = await accountWithDevice();
    const bob = await accountWithDevice();
    const event = newEvent();

    await relay(app, alice.enrolled.relay_secret, event);
    const again = await relay(app, alice.enrolled.relay_secret, event);
    await relay(app, bob.enrolled.relay_secret, event);

    expect(await again.json()).toEqual({ event_id: event.event_id, status: "duplicate" });
    expect(sent.map((item) => item.target.deviceId)).toEqual([alice.deviceId, bob.deviceId]);
  });

  it("returns 409 and Retry-After for a retry while the same event is in flight", async () => {
    const { app, sent } = appWithPush();
    const alice = await accountWithDevice();
    const event = newEvent();
    await beginEvent(createDb(env.DB), {
      accountId: alice.enrolled.account_id,
      eventKey: await keyOf(alice.enrolled.account_id, event.event_id),
    });

    const response = await relay(app, alice.enrolled.relay_secret, event);

    expect(response.headers.get("Retry-After")).toBe("30");
    await expectProblem(response, 409);
    expect(sent).toEqual([]);
  });

  it("returns 503 and Retry-After on delivery failure and accepts a retry", async () => {
    const alice = await accountWithDevice();
    const event = newEvent();
    const failing = appWithPush(async () => {
      throw new Error("token=secret-value");
    });

    const failed = await relay(failing.app, alice.enrolled.relay_secret, event);

    expect(failed.headers.get("Retry-After")).toBe("60");
    const problem = await expectProblem(failed, 503);
    expect(JSON.stringify(problem)).not.toContain("secret-value");
    const working = appWithPush();
    const retried = await relay(working.app, alice.enrolled.relay_secret, event);
    expect(await retried.json()).toEqual({ event_id: event.event_id, status: "accepted" });
    expect(working.sent).toHaveLength(1);
  });

  it("disables the device when APNs reports an invalid token", async () => {
    const { app } = appWithPush(async () => "invalid_token");
    const alice = await accountWithDevice();

    expect((await relay(app, alice.enrolled.relay_secret, newEvent())).status).toBe(202);

    expect(await listActiveDevices(createDb(env.DB), alice.enrolled.account_id)).toEqual([]);
  });

  it("accepts without sending when no device is verified, even if no APNs sender is configured", async () => {
    const { app, sent } = appWithPush();
    const { enrolled } = await enrollNewDevice();
    const alice = await accountWithDevice();

    expect((await relay(app, enrolled.relay_secret, newEvent())).status).toBe(202);
    expect(sent).toEqual([]);
    expect((await relay(createApp(), alice.enrolled.relay_secret, newEvent())).status).toBe(202);
  });

  it("rejects destinations, X IDs, tokens, text, and URLs in the body and validates event type, ID, and timestamp", async () => {
    const { app, sent } = appWithPush();
    const alice = await accountWithDevice();

    for (const extra of [
      { account_id: crypto.randomUUID() },
      { x_user_id: "12345" },
      { apns_token: newApnsToken() },
      { title: "Hello" },
      { body: "Hello" },
      { url: "https://example.com" },
      { type: "dm" },
      { post_id: "abc" },
      { post_id: "0123" },
      { post_id: "12345678901234567890" },
      { post_id: undefined },
      { type: "follow" },
      { event_id: "has space" },
      { event_id: "" },
      { occurred_at: "2026-11-04T09:00:00+09:00" },
      { occurred_at: "yesterday" },
    ]) {
      await expectProblem(await relay(app, alice.enrolled.relay_secret, newEvent(extra)), 422);
    }
    expect(sent).toEqual([]);
  });

  it("returns 422 for events older than the deduplication window and events too far in the future", async () => {
    const { app, sent } = appWithPush();
    const alice = await accountWithDevice();
    const now = Date.now();

    for (const occurredAt of [now - MAX_EVENT_AGE_MS - 60_000, now + 10 * 60 * 1000]) {
      const problem = await expectProblem(
        await relay(
          app,
          alice.enrolled.relay_secret,
          newEvent({ occurred_at: new Date(occurredAt).toISOString() }),
        ),
        422,
      );
      expect(problem.detail).toBe("The event time is out of range.");
    }
    expect(
      (
        await relay(
          app,
          alice.enrolled.relay_secret,
          newEvent({ occurred_at: new Date(now - MAX_EVENT_AGE_MS + 60_000).toISOString() }),
        )
      ).status,
    ).toBe(202);
    expect(sent).toHaveLength(1);
  });

  it("returns 401 without secrets for missing relay credentials, session tokens, and revoked credentials", async () => {
    const { app, sent } = appWithPush();
    const alice = await accountWithDevice();
    const revoked: Enrolled = (await enrollNewDevice()).enrolled;
    await revokeRelayCredential(createDb(env.DB), {
      accountId: revoked.account_id,
      credentialId: revoked.relay_credential_id ?? "",
    });

    for (const secret of [undefined, alice.enrolled.session.token, revoked.relay_secret]) {
      const response = await relay(app, secret, newEvent());
      const text = await response.clone().text();
      await expectProblem(response, 401);
      if (secret !== undefined) expect(text).not.toContain(secret);
    }
    expect(sent).toEqual([]);
  });

  it("counts requests per account and returns 429 over the limit", async () => {
    const { app } = appWithPush();
    const alice = await accountWithDevice();

    await expectLimitReached(30, async () =>
      outcomeOf((await relay(app, alice.enrolled.relay_secret, newEvent())).status, 202),
    );
  });

  it("counts malformed bodies toward the per-account limit", async () => {
    const { app } = appWithPush();
    const alice = await accountWithDevice();

    await expectLimitReached(30, async () =>
      outcomeOf(
        (await relay(app, alice.enrolled.relay_secret, newEvent({ type: "unknown" }))).status,
        422,
      ),
    );
  });

  it.each(["ExampleUser", undefined])(
    "includes the follower in follow notifications (%s)",
    async (username) => {
      const { app, sent } = appWithPush();
      const alice = await accountWithDevice();

      const event = newEvent({ type: "follow", post_id: undefined, follower_username: username });
      const response = await relay(app, alice.enrolled.relay_secret, event);

      expect(response.status).toBe(202);
      expect(sent[0]?.notification.payload).toEqual({
        aps: {
          alert: { title: "Tweetbox", "loc-key": "You have a new notification." },
          sound: "default",
          "mutable-content": 1,
        },
        event_type: "follow",
        route_id: event.route_id,
        ...(username === undefined ? {} : { follower_username: username }),
      });
    },
  );

  const followerImage = "https://pbs.twimg.com/profile_images/1/example_normal.jpg";
  it.each([
    { name: "Display name" },
    { image: followerImage },
    { name: "Display name", image: followerImage },
  ])("passes the follower profile as the actor without logging it (%o)", async (profile) => {
    const { app, sent } = appWithPush();
    const alice = await accountWithDevice();
    const route_id = crypto.randomUUID();
    const username = "ExampleUser";
    const logs = ["log", "info", "warn", "error"].map((level) =>
      vi.spyOn(console, level as "log").mockImplementation(() => {}),
    );
    const response = await relay(
      app,
      alice.enrolled.relay_secret,
      newEvent({
        type: "follow",
        post_id: undefined,
        route_id,
        follower_username: username,
        follower_name: profile.name,
        follower_image: profile.image,
      }),
    );

    expect(response.status).toBe(202);
    expect(sent[0]?.notification.payload).toEqual({
      aps: {
        alert: { title: "Tweetbox", "loc-key": "You have a new notification." },
        sound: "default",
        "mutable-content": 1,
      },
      event_type: "follow",
      route_id,
      follower_username: username,
      actor: { username, ...profile },
    });
    const logged = JSON.stringify(logs.map((spy) => spy.mock.calls));
    for (const value of [route_id, username, ...Object.values(profile)])
      expect(logged).not.toContain(value);
  });

  it("fits the largest follower profile within the 4 KB APNs limit", async () => {
    const { app, sent } = appWithPush();
    const alice = await accountWithDevice();
    const response = await relay(
      app,
      alice.enrolled.relay_secret,
      newEvent({
        type: "follow",
        post_id: undefined,
        route_id: crypto.randomUUID(),
        follower_username: "a".repeat(15),
        follower_name: "\u754c".repeat(100),
        follower_image: "https://pbs.twimg.com/profile_images/1/".padEnd(512, "a"),
      }),
    );
    expect(response.status).toBe(202);
    expect(sent).toHaveLength(1);
    const payload = sent[0]?.notification.payload;
    expect(new TextEncoder().encode(JSON.stringify(payload)).length).toBeLessThanOrEqual(4096);
  });

  it.each([
    { follower_username: undefined, follower_name: "Display name" },
    { follower_username: undefined, follower_image: followerImage },
    { follower_name: "A\u202eB" },
    { follower_name: "\u754c".repeat(101) },
    { follower_image: "https://example.com/profile_images/1/a.jpg" },
    { follower_image: `${followerImage}?name=large` },
    { follower_name: "Display name", type: "like", post_id: "123" },
    { follower_image: followerImage, type: "dm", route_id: crypto.randomUUID() },
  ])("rejects invalid follower details (%o)", async (change) => {
    const { app, sent } = appWithPush();
    const alice = await accountWithDevice();
    const event = newEvent({
      type: "follow",
      post_id: undefined,
      follower_username: "ExampleUser",
      ...change,
    });
    expect((await relay(app, alice.enrolled.relay_secret, event)).status).toBe(422);
    expect(sent).toHaveLength(0);
  });

  it.each([
    {},
    {
      follower_username: "ExampleUser",
      follower_name: "Display name",
      follower_image: followerImage,
    },
  ])("uses generic text for Worker connection test notifications (%o)", async (follower) => {
    const { app, sent } = appWithPush();
    const alice = await accountWithDevice();
    const route_id = crypto.randomUUID();

    const response = await relay(
      app,
      alice.enrolled.relay_secret,
      newEvent({
        event_id: `pairing_test_${crypto.randomUUID()}`,
        type: "follow",
        post_id: undefined,
        route_id,
        ...follower,
      }),
    );

    expect(response.status).toBe(202);
    expect(sent[0]?.notification.payload).toEqual({
      aps: { alert: { "loc-key": "You have a new notification." }, sound: "default" },
      event_type: "follow",
      route_id,
    });
  });

  it("takes over and delivers a retry for a processing record stalled for two minutes", async () => {
    const { app, sent } = appWithPush();
    const alice = await accountWithDevice();
    const event = newEvent();
    await beginEvent(
      createDb(env.DB),
      {
        accountId: alice.enrolled.account_id,
        eventKey: await keyOf(alice.enrolled.account_id, event.event_id),
      },
      new Date(Date.now() - 3 * 60 * 1000),
    );

    const response = await relay(app, alice.enrolled.relay_secret, event);

    expect(await response.json()).toEqual({ event_id: event.event_id, status: "accepted" });
    expect(sent).toHaveLength(1);
  });

  it.each(["queued", "failed", "not_configured"] as const)(
    "completes relay acceptance for %s and logs only counts at the appropriate level",
    async (outcome) => {
      const { app, sent } = appWithPush(async () => outcome);
      const alice = await accountWithDevice();
      const event = newEvent();
      const logs = vi.spyOn(console, "log").mockImplementation(() => {});
      const errors = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const response = await relay(app, alice.enrolled.relay_secret, event);
        expect(response.status).toBe(202);
        expect(await response.json()).toEqual({ event_id: event.event_id, status: "accepted" });
        const duplicate = await relay(app, alice.enrolled.relay_secret, event);
        expect(await duplicate.json()).toEqual({ event_id: event.event_id, status: "duplicate" });
        expect(sent).toHaveLength(1);
        const level = outcome === "queued" ? logs : errors;
        expect(level).toHaveBeenCalledTimes(1);
        expect(JSON.parse(String(level.mock.calls[0]?.[0]))).toEqual({
          event: "relay_delivered",
          request_id: response.headers.get("X-Request-Id"),
          outcomes: { [outcome]: 1 },
        });
        const logged = JSON.stringify([...logs.mock.calls, ...errors.mock.calls]);
        expect(logged).not.toContain(alice.apnsToken);
        expect(logged).not.toContain(alice.enrolled.relay_secret ?? "");
        if (outcome === "queued") expect(errors).not.toHaveBeenCalled();
      } finally {
        logs.mockRestore();
        errors.mockRestore();
      }
    },
  );

  it("returns 202 and logs only counts at error level for unreadable ciphertext", async () => {
    const { app, sent } = appWithPush();
    const alice = await accountWithDevice();
    await env.DB.prepare(
      "UPDATE devices SET apns_token_ciphertext = 'v1.test-1.AAAA.AAAA' WHERE id = ?",
    )
      .bind(alice.deviceId)
      .run();
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await relay(app, alice.enrolled.relay_secret, newEvent())).status).toBe(202);
    expect(JSON.stringify(errors.mock.calls)).toContain('\\"unreadable\\":1');
    expect(sent).toEqual([]);
    errors.mockRestore();
  });

  it("returns 503 on acceptance write failure and 202 on completion write failure after delivery", async () => {
    const alice = await accountWithDevice();
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    const { app, sent } = appWithPush();
    const send = (db: D1Database) =>
      app.request(
        "https://notification.test/v1/notifications",
        {
          method: "POST",
          headers: relayHeaders(alice.enrolled.relay_secret),
          body: JSON.stringify(newEvent()),
        },
        { ...env, DB: db },
      );

    const beginFails = await send(failingD1(env.DB, /INSERT INTO delivery_dedup/i));
    expect(beginFails.headers.get("Retry-After")).toBe("60");
    await expectProblem(beginFails, 503);
    expect(sent).toEqual([]);

    const completeFails = await send(failingD1(env.DB, /update "delivery_dedup"/i));
    expect(completeFails.status).toBe(202);
    expect(sent).toHaveLength(1);
    quiet.mockRestore();
  });

  it("returns 429 without sending above the daily limit and preserves responses to completed and in-flight retries", async () => {
    const { app, sent } = appWithPush();
    const alice = await accountWithDevice();
    const done = newEvent();
    await relay(app, alice.enrolled.relay_secret, done);
    const processing = newEvent();
    await beginEvent(createDb(env.DB), {
      accountId: alice.enrolled.account_id,
      eventKey: await keyOf(alice.enrolled.account_id, processing.event_id),
    });
    await env.DB.prepare("UPDATE relay_usage SET count = ? WHERE account_id = ?")
      .bind(MAX_EVENTS_PER_DAY, alice.enrolled.account_id)
      .run();

    const response = await relay(app, alice.enrolled.relay_secret, newEvent());

    // Ask the caller to wait until midnight UTC.
    const retryAfter = Number(response.headers.get("Retry-After"));
    expect(retryAfter).toBeGreaterThan(0);
    expect(retryAfter).toBeLessThanOrEqual(24 * 60 * 60);
    await expectProblem(response, 429);
    expect(sent).toHaveLength(1);
    expect(await (await relay(app, alice.enrolled.relay_secret, done)).json()).toEqual({
      event_id: done.event_id,
      status: "duplicate",
    });
    await expectProblem(await relay(app, alice.enrolled.relay_secret, processing), 409);

    // We counted this stalled event when we first accepted it. Take over and deliver it even
    // after reaching the limit.
    const stale = newEvent();
    await beginEvent(
      createDb(env.DB),
      {
        accountId: alice.enrolled.account_id,
        eventKey: await keyOf(alice.enrolled.account_id, stale.event_id),
      },
      new Date(Date.now() - 3 * 60 * 1000),
    );
    expect(await (await relay(app, alice.enrolled.relay_secret, stale)).json()).toEqual({
      event_id: stale.event_id,
      status: "accepted",
    });
    expect(sent).toHaveLength(2);
  });

  it("skips writing acceptance records and daily counts when no device is eligible", async () => {
    const { app } = appWithPush();
    const { enrolled } = await enrollNewDevice();

    expect((await relay(app, enrolled.relay_secret, newEvent())).status).toBe(202);

    for (const table of ["delivery_dedup", "relay_usage"]) {
      const row = await env.DB.prepare(
        `SELECT count(*) AS count FROM ${table} WHERE account_id = ?`,
      )
        .bind(enrolled.account_id)
        .first<{ count: number }>();
      expect(row?.count, table).toBe(0);
    }
  });

  it("passes a deadline signal to the sender, stops sending after expiry, and logs an error", async () => {
    const first = appWithPush();
    const alice = await accountWithDevice();
    await relay(first.app, alice.enrolled.relay_secret, newEvent());
    expect(first.sent[0]?.signal).toBeInstanceOf(AbortSignal);
    expect(first.sent[0]?.signal.aborted).toBe(false);

    const sent: unknown[] = [];
    const expired = createApp({
      push: async (target) => {
        sent.push(target);
        return { kind: "sent" };
      },
      relaySendBudgetMs: 0,
    });
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await relay(expired, alice.enrolled.relay_secret, newEvent())).status).toBe(202);
    expect(sent).toEqual([]);
    expect(JSON.stringify(errors.mock.calls)).toContain('\\"skipped\\":1');
    errors.mockRestore();
  });

  it("logs a takeover during delivery and avoids marking the record complete", async () => {
    const alice = await accountWithDevice();
    const event = newEvent();
    const eventKey = await keyOf(alice.enrolled.account_id, event.event_id);
    const { app } = appWithPush(async () => {
      // The lease expired and another request took over during delivery.
      await env.DB.prepare(
        "UPDATE delivery_dedup SET lease_id = 'other' WHERE account_id = ? AND event_key = ?",
      )
        .bind(alice.enrolled.account_id, eventKey)
        .run();
      return "sent";
    });
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});

    expect((await relay(app, alice.enrolled.relay_secret, event)).status).toBe(202);

    expect(JSON.stringify(errors.mock.calls)).toContain("relay_lease_lost");
    const row = await env.DB.prepare(
      "SELECT state FROM delivery_dedup WHERE account_id = ? AND event_key = ?",
    )
      .bind(alice.enrolled.account_id, eventKey)
      .first<{ state: string }>();
    expect(row?.state).toBe("processing");
    errors.mockRestore();
  });

  it("keeps raw event_id values out of acceptance records", async () => {
    const { app } = appWithPush();
    const alice = await accountWithDevice();
    const event = newEvent({ event_id: "mention:1234567890123456789" });

    await relay(app, alice.enrolled.relay_secret, event);

    const rows = await env.DB.prepare("SELECT event_key FROM delivery_dedup WHERE account_id = ?")
      .bind(alice.enrolled.account_id)
      .all<{ event_key: string }>();
    expect(rows.results.map((row) => row.event_key)).toEqual([
      await keyOf(alice.enrolled.account_id, event.event_id),
    ]);
    expect(JSON.stringify(rows.results)).not.toContain("1234567890123456789");
  });
});

function relayHeaders(secret: string | undefined): Record<string, string> {
  const headers = jsonHeaders();
  if (secret !== undefined) headers.Authorization = `Bearer ${secret}`;
  return headers;
}

/** D1 wrapper that fails only SQL statements matching `pattern` and forwards all others. */
function failingD1(db: D1Database, pattern: RegExp): D1Database {
  return new Proxy(db, {
    get(target, property, receiver) {
      if (property === "prepare") {
        return (sql: string) => {
          if (!pattern.test(sql)) return target.prepare(sql);
          const failing: unknown = new Proxy(
            {},
            {
              get: (_, name) =>
                name === "bind"
                  ? () => failing
                  : async () => {
                      throw new Error("D1_ERROR: injected failure");
                    },
            },
          );
          return failing;
        };
      }
      const value = Reflect.get(target, property, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
