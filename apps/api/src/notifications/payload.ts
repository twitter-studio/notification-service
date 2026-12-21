import { z } from "zod";
import type { DeviceTokenKeys } from "../security/device-token";
import { fromBase64Url, toBase64Url } from "../security/encoding";

// Events from the user's Worker and notification payloads sent to devices (ADR-0009).

/** Allowlisted event types. Never pass caller-supplied types straight to a device. */
export const EVENT_TYPES = [
  "mention",
  "reply",
  "quote",
  "retweet",
  "like",
  "follow",
  "dm",
] as const;

export type EventType = (typeof EVENT_TYPES)[number];
/** Types that allow post previews. Exclude follows and DMs. */
export const PREVIEW_EVENT_TYPES: ReadonlySet<EventType> = new Set([
  "mention",
  "reply",
  "quote",
  "retweet",
  "like",
]);

export const NotificationRouteID = z.uuid().brand<"NotificationRouteID">();
export type NotificationRouteID = z.infer<typeof NotificationRouteID>;

export const PreviewHandle = z.string().regex(/^[A-Za-z0-9_]{1,15}$/);
export const PreviewExcerpt = z
  .string()
  .min(1)
  .max(280)
  .refine(
    (value) => value.trim() === value && !/[\p{Cc}\p{Cs}\p{Zl}\p{Zp}\p{Bidi_Control}]/u.test(value),
  );
/** Actor display name used by the notification extension for the sender. Omit it from the title. */
export const PreviewDisplayName = z
  .string()
  .min(1)
  .max(100)
  .refine(
    (value) => value.trim() === value && !/[\p{Cc}\p{Cs}\p{Zl}\p{Zp}\p{Bidi_Control}]/u.test(value),
  );
/**
 * Actor avatar. The notification extension downloads this image, so accept only HTTPS URLs from
 * X's image host.
 */
export const PreviewImage = z
  .string()
  .max(512)
  .refine((value) => {
    // Reject query strings and fragments, including a bare trailing `?` or `#`.
    if (value.includes("?") || value.includes("#")) return false;
    try {
      const url = new URL(value);
      return (
        url.href === value &&
        url.protocol === "https:" &&
        url.hostname === "pbs.twimg.com" &&
        url.port === "" &&
        url.username === "" &&
        url.password === "" &&
        url.pathname.startsWith("/profile_images/") &&
        url.search === "" &&
        url.hash === ""
      );
    } catch {
      return false;
    }
  });
export const NotificationPreview = z.strictObject({
  author: PreviewHandle,
  excerpt: PreviewExcerpt,
  author_name: PreviewDisplayName.optional(),
  author_image: PreviewImage.optional(),
});
/** Actor details used by the extension to identify the sender for Communication Notifications. */
export const NotificationActor = z.strictObject({
  username: PreviewHandle,
  name: PreviewDisplayName.optional(),
  image: PreviewImage.optional(),
});
type NotificationPreview = z.infer<typeof NotificationPreview>;

export const DmPreviewEventID = z.string().regex(/^x2_[A-Za-z0-9_-]{43}$/);
export const SealedDmPreview = z
  .string()
  .min(39)
  .max(3400)
  .regex(/^[A-Za-z0-9_-]+$/)
  .refine((value) => fromBase64Url(value) !== undefined);
export const DmPreviewPayload = z.strictObject({
  event_id: DmPreviewEventID,
  sealed: SealedDmPreview,
});

export type RelayEvent = {
  eventId: string;
  type: EventType;
  /** Numeric tweet ID. The app uses it only to open predefined X screens. */
  postId?: string | undefined;
  routeId: NotificationRouteID;
  preview?: NotificationPreview | undefined;
  follower?: z.infer<typeof NotificationActor> | undefined;
  sealedDmPreview?: string | undefined;
};

/** Types with no associated tweet reject `post_id`. All other types require it. */
export const EVENT_TYPES_WITHOUT_POST: ReadonlySet<EventType> = new Set(["follow", "dm"]);

/**
 * Acceptance key derived from the account and caller's event_id using HMAC-SHA256 (43 Base64URL
 * characters). An event_id may contain an X ID. Storing it directly or as an unkeyed hash would
 * expose it to guessing. Including the account prevents linking identical event IDs across
 * accounts. Use a distinct prefix to separate this use of the stable device token fingerprint key
 * (ADR-0005) from fingerprints of hexadecimal tokens. The fixed length also fits the 64-byte APNs
 * apns-collapse-id limit.
 */
export async function eventKeyOf(
  keys: DeviceTokenKeys,
  accountId: string,
  eventId: string,
): Promise<string> {
  const message = ["twitter-studio/event-key/v1", accountId, eventId].join("\n");
  return toBase64Url(
    new Uint8Array(
      await crypto.subtle.sign("HMAC", keys.fingerprintKey, new TextEncoder().encode(message)),
    ),
  );
}

/** Device notification. The APNs gateway (APNS-002) sends `payload` as the body. */
export type OutgoingNotification = {
  /**
   * Collapse notifications for the same event using the `eventKeyOf` value as the APNs
   * apns-collapse-id.
   */
  eventKey: string;
  payload: RelayPayload | z.infer<typeof TestNotificationPayload>;
};

const NotificationMessage = z.enum([
  "You have a new notification.",
  "You have a new direct message.",
]);
export const DmPreviewFallbackAlert = z.strictObject({
  title: z.literal("Tweetbox"),
  "loc-key": z.literal("You have a new direct message."),
});
export const FollowFallbackAlert = z.strictObject({
  title: z.literal("Tweetbox"),
  "loc-key": z.literal("You have a new notification."),
});
export const NotificationAlert = z.union([
  FollowFallbackAlert,
  DmPreviewFallbackAlert,
  z.strictObject({ "loc-key": NotificationMessage }),
  z.strictObject({ title: z.string().regex(/^@[A-Za-z0-9_]{1,15}$/), body: PreviewExcerpt }),
]);

export const TestNotificationPayload = z.strictObject({
  aps: z.strictObject({
    alert: z.strictObject({ "loc-key": z.literal("You have a new notification.") }),
    sound: z.literal("default"),
  }),
  event_type: z.literal("test"),
});

type RelayPayload = {
  aps: { alert: z.infer<typeof NotificationAlert>; sound: "default"; "mutable-content"?: 1 };
  event_type: EventType;
  post_id?: string;
  route_id: NotificationRouteID;
  dm_preview?: z.infer<typeof DmPreviewPayload>;
  actor?: z.infer<typeof NotificationActor>;
  follower_username?: string;
};

// Existing Workers use follow for connection tests. The event ID namespace distinguishes them from
// real follows on X.
const PairingTestEventID = z.templateLiteral(["pairing_test_", z.uuidv4()]);

export function notificationPayload(event: RelayEvent): RelayPayload {
  if (event.type === "follow" && !PairingTestEventID.safeParse(event.eventId).success) {
    return {
      aps: {
        alert: { title: "Tweetbox", "loc-key": "You have a new notification." },
        sound: "default",
        "mutable-content": 1,
      },
      event_type: "follow",
      route_id: event.routeId,
      ...(event.follower === undefined ? {} : { follower_username: event.follower.username }),
      ...(event.follower?.name === undefined && event.follower?.image === undefined
        ? {}
        : { actor: event.follower }),
    };
  }
  const preview = PREVIEW_EVENT_TYPES.has(event.type) ? event.preview : undefined;
  const dmPreview =
    event.type === "dm" && event.sealedDmPreview !== undefined
      ? { event_id: event.eventId, sealed: event.sealedDmPreview }
      : undefined;
  return {
    aps: {
      alert:
        dmPreview !== undefined
          ? { title: "Tweetbox", "loc-key": "You have a new direct message." }
          : preview === undefined
            ? {
                "loc-key":
                  event.type === "dm"
                    ? "You have a new direct message."
                    : "You have a new notification.",
              }
            : { title: `@${preview.author}`, body: preview.excerpt },
      sound: "default",
      // The extension decrypts DMs or rebuilds notifications with preview sender details. Preserve
      // the title and body as a fallback if the extension does not run.
      ...(dmPreview === undefined && preview === undefined ? {} : { "mutable-content": 1 }),
    },
    event_type: event.type,
    ...(event.postId === undefined ? {} : { post_id: event.postId }),
    route_id: event.routeId,
    ...(dmPreview === undefined ? {} : { dm_preview: dmPreview }),
    ...(preview === undefined
      ? {}
      : {
          actor: {
            username: preview.author,
            ...(preview.author_name === undefined ? {} : { name: preview.author_name }),
            ...(preview.author_image === undefined ? {} : { image: preview.author_image }),
          },
        }),
  };
}
