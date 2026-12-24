// What the test program (Sources/TestRelay) asks a test to do in place of APNs.

/** Where a push goes, as the relay read it from D1. */
export type PushTarget = {
  accountId: string;
  authority:
    | { kind: "relay"; credentialId: string }
    | { kind: "installation"; installationId: string };
  tokenFingerprint: string;
  registrationCiphertext: string;
  deviceId: string;
  apnsToken: string;
  apnsEnvironment: "sandbox" | "production";
  topic: string;
};

export type OutgoingNotification = {
  /** The key of the event, which becomes the apns-collapse-id. */
  eventKey: string;
  /** The body for APNs. */
  payload: Record<string, unknown>;
};

export type PushOutcome =
  | { kind: "sent" }
  | { kind: "queued" }
  | { kind: "invalid_token"; invalidatedBefore: number }
  | { kind: "failed" }
  | { kind: "not_configured" };

/** `signal` ends when the relay stops waiting for the push. */
export type PushGateway = (
  target: PushTarget,
  notification: OutgoingNotification,
  options: { signal: AbortSignal },
) => Promise<PushOutcome>;

/** What the relay does without APNs keys. */
export const notConfiguredPushGateway: PushGateway = async () => ({ kind: "not_configured" });

/** A verification code on its way to a device. */
export type DeviceVerificationPush = {
  deviceId: string;
  registrationCiphertext: string;
  tokenFingerprint: string;
  apnsToken: string;
  apnsEnvironment: "sandbox" | "production";
  topic: string;
  /** The code that the app returns with `POST /v1/devices/{id}/verification`. */
  code: string;
};

/** Returns whether APNs took the code. */
export type DeviceVerificationSender = (push: DeviceVerificationPush) => Promise<boolean>;

export const notConfiguredVerificationSender: DeviceVerificationSender = async () => false;
