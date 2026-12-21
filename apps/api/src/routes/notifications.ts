import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import {
  beginEvent,
  completeEvent,
  consumeDailyRelayQuota,
  createDb,
  findEventState,
  invalidateDevice,
  releaseEvent,
  utcDayStart,
} from "@notification-service/db";
import { createMiddleware } from "hono/factory";
import type { AppEnv, RelayEnv } from "../app";
import { listDeliveryDevices } from "../devices/delivery";
import { ACCEPTED_EVENT_RETENTION_MS, CLEANUP_INTERVAL_MS } from "../maintenance";
import { requireRelayCredential } from "../middleware/relay";
import {
  DmPreviewEventID,
  EVENT_TYPES,
  EVENT_TYPES_WITHOUT_POST,
  eventKeyOf,
  NotificationPreview,
  NotificationRouteID,
  notificationPayload,
  PREVIEW_EVENT_TYPES,
  PreviewDisplayName,
  PreviewHandle,
  PreviewImage,
  SealedDmPreview,
} from "../notifications/payload";
import type { PushGateway, PushOutcome } from "../notifications/push";
import { requireDeliveryEnabled } from "../operations";
import { ProblemError } from "../problem";
import { loadDeviceTokenKeys, openDeviceToken } from "../security/device-token";
import { enforceRateLimit } from "../security/rate-limit";
import { recordTelemetry } from "../telemetry";
import { commonProblems, problemResponse, retryableProblemResponse } from "./openapi";

// Accept events from the user's Worker and deliver them to that account's devices (design §4,
// API-003, ADR-0009). Only the relay credential determines the account.

/** Maximum permitted clock skew between sender and server. */
export const EVENT_CLOCK_SKEW_MS = 5 * 60 * 1000;

/**
 * Subtract the cleanup interval and clock skew from the deduplication retention period to prevent
 * replays after deletion.
 */
export const MAX_EVENT_AGE_MS =
  ACCEPTED_EVENT_RETENTION_MS - CLEANUP_INTERVAL_MS - EVENT_CLOCK_SKEW_MS;

/**
 * Count accepted events in the database to cap daily volume per account and prevent a single
 * account from consuming the Free plan's 100,000 D1 row writes per day (ADR-0009).
 */
export const MAX_EVENTS_PER_DAY = 1000;

/**
 * Stop delivery before the two-minute acceptance lease expires to avoid overlapping with a
 * takeover.
 */
export const SEND_BUDGET_MS = 60 * 1000;

const IN_PROGRESS_RETRY_AFTER_SECONDS = 30;
const UNAVAILABLE_RETRY_AFTER_SECONDS = 60;

const EventSchema = z
  .strictObject({
    event_id: z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/),
    type: z.enum(EVENT_TYPES),
    // X IDs are 64-bit integers with up to 19 digits. The app checks 19-digit values for int64
    // overflow.
    post_id: z
      .string()
      .regex(/^[1-9][0-9]{0,18}$/)
      .optional()
      .openapi({ description: "Tweet ID. Omit for follow and dm" }),
    route_id: NotificationRouteID.optional().openapi({
      description:
        "Identifies the account to select in the app. Required for DMs. Does not affect device routing",
    }),
    preview: NotificationPreview.optional().openapi({
      description:
        "For mentions, replies, quotes, retweets, and likes only. Include the actor's username without @ and an excerpt of the post text returned by X. Optionally include the same account's display name (author_name) and profile image URL (author_image, under https://pbs.twimg.com/profile_images/ with no query or fragment). The app extension uses these fields for the sender in Communication Notifications",
    }),
    follower_username: PreviewHandle.optional().openapi({
      description:
        "For follow only. Username of the follower without @, for both public and protected accounts",
    }),
    follower_name: PreviewDisplayName.optional().openapi({
      description:
        "For follow only. Display name of the account identified by follower_username. Requires follower_username",
    }),
    follower_image: PreviewImage.optional().openapi({
      description:
        "For follow only. Profile image URL of the account identified by follower_username. Must start with https://pbs.twimg.com/profile_images/ and have no query or fragment. Requires follower_username",
    }),
    dm_preview: SealedDmPreview.optional().openapi({
      description: "DM ciphertext bound to the account route and event ID. Decrypted on the device",
    }),
    occurred_at: z.iso.datetime().openapi({ description: "Event time in UTC with a trailing Z" }),
  })
  .openapi("RelayEvent");

/** Count after credential verification and before body validation to include malformed bodies. */
const relayRateLimit = createMiddleware<RelayEnv>(async (c, next) => {
  await enforceRateLimit(c.env.RELAY_RATE_LIMITER, `relay:${c.get("relayCredential").accountId}`);
  await next();
});

const route = createRoute({
  method: "post",
  path: "/v1/notifications",
  operationId: "relayNotification",
  middleware: [requireRelayCredential, relayRateLimit] as const,
  security: [{ relay: [] }],
  summary:
    "Accept an event from the user's Worker and deliver it to devices on the account identified by the relay credential",
  request: {
    body: { required: true, content: { "application/json": { schema: EventSchema } } },
  },
  responses: {
    202: {
      description:
        "Event accepted. This does not confirm display on a device. `duplicate` indicates a retry of a previously accepted event",
      content: {
        "application/json": {
          schema: z
            .object({ event_id: z.string(), status: z.enum(["accepted", "duplicate"]) })
            .openapi("RelayAccepted"),
        },
      },
    },
    401: problemResponse("Missing or unusable relay credential. Do not retry"),
    409: retryableProblemResponse("Delivery of this event is already in progress"),
    503: retryableProblemResponse("Delivery failed"),
    ...commonProblems,
  },
});

function inProgress(): ProblemError {
  return new ProblemError(409, "Conflict", "The event is being processed.", {
    "Retry-After": String(IN_PROGRESS_RETRY_AFTER_SECONDS),
  });
}

function unavailable(): ProblemError {
  return new ProblemError(503, "Service Unavailable", undefined, {
    "Retry-After": String(UNAVAILABLE_RETRY_AFTER_SECONDS),
  });
}

export function registerNotifications(
  app: OpenAPIHono<AppEnv>,
  push: PushGateway,
  sendBudgetMs: number,
) {
  app.openapi(route, async (c) => {
    const credential = c.get("relayCredential");
    const body = c.req.valid("json");
    requireDeliveryEnabled(c.env, { credentialId: credential.id, type: body.type });
    if (EVENT_TYPES_WITHOUT_POST.has(body.type) === (body.post_id !== undefined))
      throw new ProblemError(422, "Unprocessable Content", "The post ID does not match the type.");
    if (body.preview !== undefined && !PREVIEW_EVENT_TYPES.has(body.type))
      throw new ProblemError(422, "Unprocessable Content", "The preview does not match the type.");
    if (body.follower_username !== undefined && body.type !== "follow")
      throw new ProblemError(422, "Unprocessable Content", "The follower does not match the type.");
    if (
      body.follower_username === undefined &&
      (body.follower_name !== undefined || body.follower_image !== undefined)
    )
      throw new ProblemError(
        422,
        "Unprocessable Content",
        "A follower profile requires a username.",
      );
    if (body.type === "dm" && body.route_id === undefined)
      throw new ProblemError(422, "Unprocessable Content", "A DM requires an account route.");
    if (
      body.dm_preview !== undefined &&
      (body.type !== "dm" || !DmPreviewEventID.safeParse(body.event_id).success)
    )
      throw new ProblemError(
        422,
        "Unprocessable Content",
        "The encrypted preview does not match the event.",
      );
    const now = new Date();
    const occurredAt = Date.parse(body.occurred_at);
    if (
      occurredAt > now.getTime() + EVENT_CLOCK_SKEW_MS ||
      occurredAt < now.getTime() - MAX_EVENT_AGE_MS
    )
      throw new ProblemError(422, "Unprocessable Content", "The event time is out of range.");

    const db = createDb(c.env.DB);
    const logFailure = (
      event:
        | "relay_accept_failed"
        | "relay_delivery_failed"
        | "relay_lease_lost"
        | "relay_complete_failed",
    ) =>
      console.error(
        JSON.stringify({
          event,
          request_id: c.get("requestId"),
        }),
      );
    const respond = (status: "accepted" | "duplicate") => {
      recordTelemetry({
        event: "notification_accepted",
        request_id: c.get("requestId"),
        outcome: status,
      });
      return c.json({ event_id: body.event_id, status }, 202);
    };

    let devices: Awaited<ReturnType<typeof listDeliveryDevices>>;
    let keys: Awaited<ReturnType<typeof loadDeviceTokenKeys>>;
    let event: { accountId: string; eventKey: string };
    let start: Awaited<ReturnType<typeof beginEvent>>;
    try {
      devices = await listDeliveryDevices(db, credential.accountId, c.env);
      // Accept without recording if there are no destinations to avoid D1 writes.
      if (devices.length === 0) return respond("accepted");
      keys = await loadDeviceTokenKeys(c.env);
      event = {
        accountId: credential.accountId,
        eventKey: await eventKeyOf(keys, credential.accountId, body.event_id),
      };
      // Handle completed and in-flight duplicates before checking the daily limit so retries
      // receive consistent responses even after the limit is reached.
      const state = await findEventState(db, event, now);
      if (state === "done") return respond("duplicate");
      if (state === "in_progress") throw inProgress();
      // Increment the daily counter only for new events. We already counted stalled events
      // when we first accepted them.
      if (
        state === "new" &&
        !(await consumeDailyRelayQuota(
          db,
          { accountId: credential.accountId, limit: MAX_EVENTS_PER_DAY },
          now,
        ))
      ) {
        // Ask the caller to wait until the next quota reset at midnight UTC.
        const retryAfter = Math.ceil(
          (utcDayStart(now).getTime() + 24 * 60 * 60 * 1000 - now.getTime()) / 1000,
        );
        throw new ProblemError(429, "Too Many Requests", undefined, {
          "Retry-After": String(retryAfter),
        });
      }
      // Use server time so the sender cannot cause early deletion of the acceptance record.
      start = await beginEvent(db, event, now);
    } catch (error) {
      if (error instanceof ProblemError) throw error;
      logFailure("relay_accept_failed");
      throw unavailable();
    }
    // Another request accepted the event after our read.
    if (start.kind === "done") return respond("duplicate");
    if (start.kind === "in_progress") throw inProgress();
    const lease = { ...event, leaseId: start.leaseId };

    const outcomes: Partial<Record<PushOutcome["kind"] | "unreadable" | "skipped", number>> = {};
    const count = (outcome: PushOutcome["kind"] | "unreadable" | "skipped") => {
      outcomes[outcome] = (outcomes[outcome] ?? 0) + 1;
    };
    const deadline = Date.now() + sendBudgetMs;
    try {
      const notification = {
        eventKey: event.eventKey,
        payload: notificationPayload({
          eventId: body.event_id,
          type: body.type,
          postId: body.post_id,
          routeId: body.route_id,
          preview: body.preview,
          follower:
            body.follower_username === undefined
              ? undefined
              : {
                  username: body.follower_username,
                  name: body.follower_name,
                  image: body.follower_image,
                },
          sealedDmPreview: body.dm_preview,
        }),
      };
      for (const device of devices) {
        const remaining = deadline - Date.now();
        // Skip remaining devices at the deadline to avoid duplicate delivery by a request that
        // takes over the expired lease.
        if (remaining <= 0) {
          count("skipped");
          continue;
        }
        let apnsToken: string;
        try {
          apnsToken = await openDeviceToken(keys, {
            ciphertext: device.apnsTokenCiphertext,
            fingerprint: device.tokenFingerprint,
            installationId: device.installationId,
            apnsEnvironment: device.apnsEnvironment,
            topic: device.topic,
          });
        } catch {
          // Skip unreadable ciphertext, such as after key removal or tampering, and continue with
          // other devices.
          count("unreadable");
          continue;
        }
        const outcome = await push(
          {
            accountId: credential.accountId,
            authority: { kind: "relay", credentialId: credential.id },
            registrationCiphertext: device.apnsTokenCiphertext,
            tokenFingerprint: device.tokenFingerprint,
            deviceId: device.id,
            apnsToken,
            apnsEnvironment: device.apnsEnvironment,
            topic: device.topic,
          },
          notification,
          { signal: AbortSignal.timeout(remaining) },
        );
        count(outcome.kind);
        if (outcome.kind === "invalid_token")
          await invalidateDevice(db, {
            deviceId: device.id,
            registrationCiphertext: device.apnsTokenCiphertext,
            invalidatedBefore: new Date(outcome.invalidatedBefore),
            tokenFingerprint: device.tokenFingerprint,
            apnsEnvironment: device.apnsEnvironment,
            topic: device.topic,
          });
      }
    } catch {
      // On a delivery failure such as a D1 or key configuration error, delete the acceptance
      // record to allow retries. Partial delivery can produce duplicate notifications on retry
      // (at-least-once delivery, ADR-0001 §5).
      await releaseEvent(db, lease).catch(() => {});
      logFailure("relay_delivery_failed");
      throw unavailable();
    }

    // Return 202 after delivery even if finalizing the record fails. A 503 would cause another
    // send on retry. The record stays in progress, so a retry after lease expiry can still send
    // again.
    try {
      // A false result means the lease expired and another request took over. Both requests send,
      // producing duplicate notifications.
      if (!(await completeEvent(db, lease))) logFailure("relay_lease_lost");
    } catch {
      logFailure("relay_complete_failed");
    }
    const incomplete = (
      ["unreadable", "failed", "not_configured", "retry_later", "skipped"] as const
    ).some((outcome) => (outcomes[outcome] ?? 0) > 0);
    // Log failed deliveries at error level to surface key rotation problems or APNs outages. The
    // sender schedules delayed per-device retries for transient APNs failures (ADR-0011).
    (incomplete ? console.error : console.log)(
      JSON.stringify({ event: "relay_delivered", request_id: c.get("requestId"), outcomes }),
    );
    return respond("accepted");
  });
}
