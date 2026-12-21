import type {
  ApnsEnvironment,
  DeviceTokenCiphertext,
  DeviceTokenFingerprint,
} from "@notification-service/db";

// Push notification for verifying device token ownership (ADR-0008, ADR-0011).

export type DeviceVerificationPush = {
  deviceId: string;
  registrationCiphertext: DeviceTokenCiphertext;
  tokenFingerprint: DeviceTokenFingerprint;
  /** Lowercase hexadecimal token. Never log it. */
  apnsToken: string;
  apnsEnvironment: ApnsEnvironment;
  topic: string;
  /** Code the app returns via `POST /v1/devices/{id}/verification`. Never log it. */
  code: string;
};

/** Send a verification push and return true on success. */
export type DeviceVerificationSender = (push: DeviceVerificationPush) => Promise<boolean>;

/**
 * Default sender for missing configuration or tests without an injected sender. Return false
 * without sending. The device stays unverified and receives no notifications.
 */
export const notConfiguredVerificationSender: DeviceVerificationSender = async () => {
  console.warn(
    JSON.stringify({ event: "device_verification_not_sent", reason: "apns_not_configured" }),
  );
  return false;
};

export const DEVICE_VERIFICATION_TTL_MS = 10 * 60 * 1000;
