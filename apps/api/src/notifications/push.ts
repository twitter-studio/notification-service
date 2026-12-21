import type {
  ApnsEnvironment,
  DeviceTokenCiphertext,
  DeviceTokenFingerprint,
} from "@notification-service/db";
import type { OutgoingNotification } from "./payload";

// Device notification delivery interface (PushGateway in design §5).

export type PushAuthority =
  { kind: "relay"; credentialId: string } | { kind: "installation"; installationId: string };

export type PushTarget = {
  accountId: string;
  authority: PushAuthority;
  tokenFingerprint: DeviceTokenFingerprint;
  registrationCiphertext: DeviceTokenCiphertext;
  deviceId: string;
  /** Lowercase hexadecimal token. Never log it. */
  apnsToken: string;
  apnsEnvironment: ApnsEnvironment;
  topic: string;
};

export type PushOutcome =
  | { kind: "sent" }
  | { kind: "queued" }
  | { kind: "invalid_token"; invalidatedBefore: number }
  | { kind: "retry_later" }
  | { kind: "failed" }
  | { kind: "not_configured" };

/**
 * The sender uses `signal` to cancel APNs requests at the delivery deadline, before the acceptance
 * lease expires.
 */
export type PushGateway = (
  target: PushTarget,
  notification: OutgoingNotification,
  options: { signal: AbortSignal },
) => Promise<PushOutcome>;

/** Default sender for missing configuration or tests without an injected sender. Sends nothing. */
export const notConfiguredPushGateway: PushGateway = async () => ({ kind: "not_configured" });
