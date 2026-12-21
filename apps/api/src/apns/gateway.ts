import {
  createDb,
  findActiveInstallation,
  invalidateDevice,
  isRelayCredentialActive,
} from "@notification-service/db";
import { z } from "zod";
import { listDeliveryDevices, type TopicEnv } from "../devices/delivery";
import { DEVICE_VERIFICATION_TTL_MS, type DeviceVerificationSender } from "../devices/verification";
import {
  DmPreviewFallbackAlert,
  DmPreviewPayload,
  EVENT_TYPES,
  FollowFallbackAlert,
  NotificationActor,
  NotificationAlert,
  NotificationRouteID,
  PREVIEW_EVENT_TYPES,
  PreviewHandle,
} from "../notifications/payload";
import type { PushGateway } from "../notifications/push";
import { loadDeviceTokenKeys, openDeviceToken } from "../security/device-token";
import { recordTelemetry } from "../telemetry";
import { ApnsClient, type ApnsResult } from "./client";

const RETENTION_MS = 60 * 60 * 1000;
const MAX_QUEUE_ATTEMPTS = 2;
const Payload = z
  .strictObject({
    aps: z.strictObject({
      alert: NotificationAlert,
      sound: z.literal("default"),
      "mutable-content": z.literal(1).optional(),
    }),
    event_type: z.enum([...EVENT_TYPES, "test"]),
    post_id: z
      .string()
      .regex(/^[1-9][0-9]{0,18}$/)
      .optional(),
    route_id: NotificationRouteID.optional(),
    dm_preview: DmPreviewPayload.optional(),
    actor: NotificationActor.optional(),
    follower_username: PreviewHandle.optional(),
  })
  .refine((payload) => {
    const hasPreview = payload.dm_preview !== undefined;
    const hasActor = payload.actor !== undefined;
    if (payload.event_type === "follow" && payload.aps["mutable-content"] === 1)
      return (
        !hasPreview &&
        payload.post_id === undefined &&
        FollowFallbackAlert.safeParse(payload.aps.alert).success &&
        (payload.actor === undefined ||
          (payload.actor.username === payload.follower_username &&
            (payload.actor.name !== undefined || payload.actor.image !== undefined)))
      );
    if (payload.follower_username !== undefined) return false;
    if ((hasPreview || hasActor) !== (payload.aps["mutable-content"] === 1)) return false;
    if (hasActor)
      return (
        !hasPreview &&
        PREVIEW_EVENT_TYPES.has(payload.event_type) &&
        "title" in payload.aps.alert &&
        payload.aps.alert.title === `@${payload.actor?.username}`
      );
    if (payload.event_type !== "dm") return !hasPreview;
    return (
      payload.route_id !== undefined &&
      "loc-key" in payload.aps.alert &&
      (!hasPreview || DmPreviewFallbackAlert.safeParse(payload.aps.alert).success)
    );
  });
const RetryJob = z.strictObject({
  accountId: z.uuid(),
  authority: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("relay"), credentialId: z.uuid() }),
    z.strictObject({ kind: z.literal("installation"), installationId: z.uuid() }),
  ]),
  deviceId: z.uuid(),
  fingerprint: z.string().regex(/^f1\.[A-Za-z0-9_-]{43}$/),
  environment: z.enum(["sandbox", "production"]),
  topic: z.string().max(255),
  eventKey: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  apnsId: z.uuid(),
  expiresAt: z.number().int().nonnegative(),
  payload: Payload,
});

type Job = z.infer<typeof RetryJob>;

/** Add 0–10% jitter to the base delay. Wait at least 15 minutes after a 5xx. */
export function retryDelay(base: number, attempt: number, random = Math.random): number {
  const exponential = Math.min(1800, base * 2 ** Math.max(0, attempt - 1));
  return exponential + Math.floor(exponential * 0.1 * random());
}

type GatewayEnv = Pick<
  Env,
  | "DB"
  | "APNS_RETRIES"
  | "APNS_PROVIDER_KEYS"
  | "DEVICE_TOKEN_KEYS"
  | "DEVICE_TOKEN_FINGERPRINT_KEY"
  | "DEVICE_TOKEN_KEY_CHECKS"
> &
  TopicEnv;

export class ApnsPushGateway {
  readonly push: PushGateway;
  readonly sendDeviceVerification: DeviceVerificationSender;
  private readonly client: ApnsClient;
  private readonly now: () => number;
  private readonly queue: Pick<Queue, "send">;

  constructor(
    private readonly env: GatewayEnv,
    options: {
      send?: typeof fetch;
      now?: () => number;
      queue?: Pick<Queue, "send">;
      client?: ApnsClient;
    } = {},
  ) {
    this.client = options.client ?? new ApnsClient(env.APNS_PROVIDER_KEYS, options);
    this.now = options.now ?? Date.now;
    this.queue = options.queue ?? env.APNS_RETRIES;
    this.push = async (target, notification, { signal }) => {
      const apnsId = crypto.randomUUID();
      const expiresAt = this.now() + RETENTION_MS;
      const result = await this.client.deliver({
        target,
        payload: notification.payload,
        pushType: "alert",
        id: apnsId,
        expiresAt,
        collapseId: notification.eventKey,
        signal,
      });
      if (result.kind !== "retry") return result;
      const job: Job = {
        accountId: target.accountId,
        authority: target.authority,
        deviceId: target.deviceId,
        fingerprint: target.tokenFingerprint,
        environment: target.apnsEnvironment,
        topic: target.topic,
        eventKey: notification.eventKey,
        apnsId,
        expiresAt,
        payload: notification.payload,
      };
      // Keep plaintext tokens, signing keys, and verification codes out of the queue. Recheck
      // current D1 state before retrying.
      const delay = retryDelay(result.delaySeconds, 1);
      await this.queue.send(job, { delaySeconds: delay });
      recordTelemetry({
        event: "delivery_retry",
        stage: "queued",
        attempt: 1,
        delay_seconds: delay,
      });
      return { kind: "queued" };
    };
    this.sendDeviceVerification = async (push) => {
      const result = await this.client.deliver({
        target: push,
        pushType: "background",
        id: crypto.randomUUID(),
        expiresAt: this.now() + DEVICE_VERIFICATION_TTL_MS,
        signal: AbortSignal.timeout(10_000),
        payload: {
          aps: { "content-available": 1 },
          verification: { device_id: push.deviceId, code: push.code },
        },
      });
      if (result.kind === "invalid_token")
        await invalidateDevice(createDb(this.env.DB), {
          deviceId: push.deviceId,
          tokenFingerprint: push.tokenFingerprint,
          registrationCiphertext: push.registrationCiphertext,
          invalidatedBefore: new Date(result.invalidatedBefore),
          apnsEnvironment: push.apnsEnvironment,
          topic: push.topic,
        });
      // Verification codes expire in 10 minutes. Issue a fresh code on re-registration instead of
      // retrying after 15 minutes.
      return result.kind === "sent";
    };
  }

  async consume(
    batch: MessageBatch<unknown>,
    {
      allowRelay = () => true,
    }: { allowRelay?: (credentialId: string, type: string) => boolean } = {},
  ): Promise<void> {
    for (const message of batch.messages) {
      let result: ApnsResult;
      try {
        if (message.attempts > MAX_QUEUE_ATTEMPTS) {
          recordTelemetry({ event: "delivery_discarded", reason: "attempt_limit" });
          message.ack();
          continue;
        }
        const parsed = RetryJob.safeParse(message.body);
        if (!parsed.success) {
          recordTelemetry({ event: "delivery_discarded", reason: "invalid_job" });
          console.error(JSON.stringify({ event: "apns_retry_invalid_job" }));
          message.ack();
          continue;
        }
        const job = parsed.data;
        if (
          job.authority.kind === "relay" &&
          !allowRelay(job.authority.credentialId, job.payload.event_type)
        ) {
          recordTelemetry({ event: "delivery_discarded", reason: "operations_paused" });
          message.ack();
          continue;
        }
        if (job.expiresAt <= this.now() || job.expiresAt > this.now() + RETENTION_MS) {
          recordTelemetry({ event: "delivery_discarded", reason: "expired" });
          message.ack();
          continue;
        }
        const db = createDb(this.env.DB);
        const authority = job.authority;
        const authorized =
          authority.kind === "relay"
            ? await isRelayCredentialActive(
                db,
                { accountId: job.accountId, credentialId: authority.credentialId },
                new Date(this.now()),
              )
            : (await findActiveInstallation(db, authority.installationId))?.accountId ===
              job.accountId;
        if (!authorized) {
          recordTelemetry({ event: "delivery_discarded", reason: "unauthorized" });
          message.ack();
          continue;
        }
        const device = (await listDeliveryDevices(db, job.accountId, this.env)).find(
          (d) =>
            d.id === job.deviceId &&
            (authority.kind === "relay" || d.installationId === authority.installationId) &&
            d.tokenFingerprint === job.fingerprint &&
            d.apnsEnvironment === job.environment &&
            d.topic === job.topic,
        );
        // Skip stale jobs after deletion, revocation, opt-out, or token rotation.
        if (device === undefined) {
          recordTelemetry({ event: "delivery_discarded", reason: "inactive_device" });
          message.ack();
          continue;
        }
        const keys = await loadDeviceTokenKeys(this.env);
        const apnsToken = await openDeviceToken(keys, {
          ciphertext: device.apnsTokenCiphertext,
          fingerprint: device.tokenFingerprint,
          installationId: device.installationId,
          apnsEnvironment: device.apnsEnvironment,
          topic: device.topic,
        });
        result = await this.client.deliver({
          target: { apnsToken, apnsEnvironment: device.apnsEnvironment, topic: device.topic },
          payload: job.payload,
          pushType: "alert",
          id: job.apnsId,
          expiresAt: job.expiresAt,
          collapseId: job.eventKey,
          signal: AbortSignal.timeout(10_000),
        });
        if (result.kind === "invalid_token")
          await invalidateDevice(db, {
            deviceId: device.id,
            registrationCiphertext: device.apnsTokenCiphertext,
            invalidatedBefore: new Date(result.invalidatedBefore),
            tokenFingerprint: device.tokenFingerprint,
            apnsEnvironment: device.apnsEnvironment,
            topic: device.topic,
          });
      } catch {
        // Keep raw queue exceptions and bodies out of logs. Limit retries even for key
        // configuration errors and transient D1 failures.
        result = { kind: "retry", delaySeconds: 900 };
      }
      if (result.kind === "retry" && message.attempts < MAX_QUEUE_ATTEMPTS) {
        const delay = retryDelay(result.delaySeconds, message.attempts + 1);
        message.retry({ delaySeconds: delay });
        recordTelemetry({
          event: "delivery_retry",
          stage: "requeued",
          attempt: message.attempts + 1,
          delay_seconds: delay,
        });
      } else {
        if (result.kind !== "sent" && result.kind !== "invalid_token")
          console.error(JSON.stringify({ event: "apns_delivery_exhausted", outcome: result.kind }));
        message.ack();
      }
    }
  }
}
