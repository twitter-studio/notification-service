import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import {
  createDb,
  createDeviceVerification,
  deviceAwaitsVerification,
  disableDeviceByUser,
  enableDeviceByUser,
  findActiveInstallation,
  findInstallationDevice,
  isUniqueViolation,
  markDeviceVerified,
  registerDeviceToken,
} from "@notification-service/db";
import type { AppEnv } from "../app";
import { allowedTopics } from "../devices/delivery";
import type { DeviceVerificationSender } from "../devices/verification";
import { DEVICE_VERIFICATION_TTL_MS } from "../devices/verification";
import { requireSession } from "../middleware/session";
import { isPublicTrialResume, requireDeliveryEnabled } from "../operations";
import { ProblemError } from "../problem";
import { hashBearerToken, newBearerToken } from "../security/bearer";
import { challengeKeyFromEnv, InvalidChallengeError, verifyChallenge } from "../security/challenge";
import {
  InvalidDeviceTokenError,
  loadDeviceTokenKeys,
  normalizeDeviceToken,
  sealDeviceToken,
} from "../security/device-token";
import {
  deviceMessage,
  parseInstallationPublicKey,
  verifyInstallationSignature,
} from "../security/installation-key";
import { enforceRateLimit, isWithinRateLimit, rateLimitKeyOf } from "../security/rate-limit";
import {
  commonProblems,
  idSchema,
  problemResponse,
  retryableProblemResponse,
  sessionProblems,
  signedSessionProblems,
} from "./openapi";

// Register, replace, disable, and verify APNs device tokens (design §4, API-002, ADR-0008). In v1
// each installation has one device, so `{id}` is the installation ID. Only the session's
// installation is eligible.

/** Verification code lifetime. */

const ParamsSchema = z.object({ id: idSchema("Installation ID") });

export const deviceFields = {
  device_id: z.string(),
  state: z.enum(["active", "disabled_by_user", "invalidated"]),
  /**
   * Whether token ownership has been verified. Withhold notifications until verification succeeds.
   */
  verified: z.boolean(),
};

const DeviceSchema = z.object(deviceFields).openapi("Device");

const putRoute = createRoute({
  operationId: "putDevice",
  method: "put",
  path: "/v1/devices/{id}",
  middleware: [requireSession] as const,
  security: [{ session: [] }],
  summary:
    "Register or replace the device's APNs token, environment, and topic. Send a verification push if still unverified",
  request: {
    params: ParamsSchema,
    body: {
      required: true,
      content: {
        "application/json": {
          schema: z
            .object({
              apns_token: z.string().max(256),
              apns_environment: z.enum(["sandbox", "production"]),
              topic: z.string().max(255),
              /**
               * Set true to receive notifications or false to pause them. Omit to preserve the
               * current setting during token rotation.
               */
              enabled: z.boolean().optional(),
              challenge: z.string().max(512),
              signature: z.string().max(128),
            })
            .openapi("DeviceRegistration"),
        },
      },
    },
  },
  responses: {
    200: {
      description: "Registered device",
      content: {
        "application/json": {
          // List fields explicitly. Extending Device creates an allOf and splits the generated
          // Swift type in two.
          schema: z
            .object({
              ...deviceFields,
              /** Whether a verification push was sent. False if the APNs sender is unavailable. */
              verification_sent: z.boolean(),
            })
            .openapi("DeviceRegistrationResult"),
        },
      },
    },
    ...signedSessionProblems,
    404: problemResponse("Installation does not match the session"),
    409: problemResponse("Challenge already used"),
    503: retryableProblemResponse("Ownership verification delivery is paused"),
    ...commonProblems,
  },
});

const verifyRoute = createRoute({
  operationId: "verifyDevice",
  method: "post",
  path: "/v1/devices/{id}/verification",
  middleware: [requireSession] as const,
  security: [{ session: [] }],
  summary: "Verify device token ownership by returning the code from the verification push",
  request: {
    params: ParamsSchema,
    body: {
      required: true,
      content: {
        "application/json": {
          schema: z.object({ code: z.string().max(64) }).openapi("DeviceVerification"),
        },
      },
    },
  },
  responses: {
    200: {
      description: "Device verified",
      content: { "application/json": { schema: DeviceSchema } },
    },
    ...sessionProblems,
    404: problemResponse("Installation does not match the session or device does not exist"),
    ...commonProblems,
  },
});

const disableRoute = createRoute({
  operationId: "disableDevice",
  method: "delete",
  path: "/v1/devices/{id}",
  middleware: [requireSession] as const,
  security: [{ session: [] }],
  summary: "Stop notifications for a device",
  request: { params: ParamsSchema },
  responses: {
    204: { description: "Notifications stopped" },
    ...sessionProblems,
    404: problemResponse("Installation does not match the session or device does not exist"),
    ...commonProblems,
  },
});

export function registerDevices(
  app: OpenAPIHono<AppEnv>,
  sendVerification: DeviceVerificationSender,
) {
  app.openapi(putRoute, async (c) => {
    requireDeliveryEnabled(c.env);
    const session = c.get("session");
    const { id } = c.req.valid("param");
    // Return 404 for all other installation IDs regardless of whether they exist.
    if (id !== session.installationId) throw new ProblemError(404, "Not Found");
    const body = c.req.valid("json");
    if (!allowedTopics(c.env).has(body.topic))
      throw new ProblemError(422, "Unprocessable Content", "The topic is not allowed.");
    let apnsToken: string;
    try {
      apnsToken = normalizeDeviceToken(body.apns_token);
    } catch (error) {
      if (error instanceof InvalidDeviceTokenError)
        throw new ProblemError(422, "Unprocessable Content", "The APNs token is invalid.");
      throw error;
    }

    const now = new Date();
    let challenge: { nonce: string; expiresAt: Date };
    try {
      challenge = await verifyChallenge(
        await challengeKeyFromEnv(c.env),
        body.challenge,
        "device",
        now,
      );
    } catch (error) {
      if (error instanceof InvalidChallengeError)
        throw new ProblemError(401, "Unauthorized", "The challenge is invalid.");
      throw error;
    }
    const db = createDb(c.env.DB);
    const installation = await findActiveInstallation(db, session.installationId);
    const device = {
      apnsEnvironment: body.apns_environment,
      topic: body.topic,
      apnsToken,
      enabled: body.enabled,
    };
    const verified =
      installation !== undefined &&
      installation.accountId === session.accountId &&
      (await verifyInstallationSignature(
        parseInstallationPublicKey(installation.publicKey),
        deviceMessage(body.challenge, session.installationId, device),
        body.signature,
      ));
    if (!verified) throw new ProblemError(401, "Unauthorized", "The signature is invalid.");
    await enforceRateLimit(c.env.INSTALLATION_RATE_LIMITER, `device:${session.installationId}`);

    const keys = await loadDeviceTokenKeys(c.env);
    const sealed = await sealDeviceToken(keys, apnsToken, {
      installationId: session.installationId,
      apnsEnvironment: body.apns_environment,
      topic: body.topic,
    });
    const existingTokenOnly = isPublicTrialResume(c.env);
    if (existingTokenOnly) requireDeliveryEnabled(c.env);
    let registration: Awaited<ReturnType<typeof registerDeviceToken>>;
    try {
      registration = await registerDeviceToken(
        db,
        {
          accountId: session.accountId,
          installationId: session.installationId,
          apnsTokenCiphertext: sealed.ciphertext,
          tokenFingerprint: sealed.fingerprint,
          apnsEnvironment: body.apns_environment,
          topic: body.topic,
          challenge,
          existingTokenOnly,
        },
        now,
      );
    } catch (error) {
      if (isUniqueViolation(error, "used_challenges.nonce"))
        throw new ProblemError(409, "Conflict", "The challenge has already been used.");
      throw error;
    }
    if (registration.kind === "rejected") {
      if (existingTokenOnly && (await findInstallationDevice(db, session)) !== undefined)
        throw new ProblemError(409, "Conflict", "The registered APNs token does not match.");
      throw new ProblemError(401, "Unauthorized", "The installation is not active.");
    }
    const owner = { accountId: session.accountId, deviceId: registration.deviceId };
    if (body.enabled === true) await enableDeviceByUser(db, owner, now);
    if (body.enabled === false) await disableDeviceByUser(db, owner, now);

    // Send a verification push only for the current unverified token. Anyone who knows a token can
    // trigger requests from another account, so apply a per-token limit only to sends. At the
    // limit, accept registration without sending or replacing an existing code. This keeps others
    // from forcing a 429 on the owner.
    const target = {
      ...owner,
      tokenFingerprint: sealed.fingerprint,
      apnsEnvironment: body.apns_environment,
      topic: body.topic,
    };
    const code = newBearerToken("verification");
    const verificationSent =
      (await deviceAwaitsVerification(db, target)) &&
      (await isWithinRateLimit(
        c.env.TOKEN_RATE_LIMITER,
        `device-token:${await rateLimitKeyOf(sealed.fingerprint)}`,
      )) &&
      // Record the code against the token in this request. If the row now has another token, skip
      // both the write and the push.
      (await createDeviceVerification(
        db,
        {
          ...target,
          codeHash: await hashBearerToken(code),
          expiresAt: new Date(now.getTime() + DEVICE_VERIFICATION_TTL_MS),
        },
        now,
      )) &&
      (await sendVerification({
        deviceId: registration.deviceId,
        tokenFingerprint: sealed.fingerprint,
        registrationCiphertext: sealed.ciphertext,
        apnsToken,
        apnsEnvironment: body.apns_environment,
        topic: body.topic,
        code,
      }));

    const current = await findInstallationDevice(db, session);
    if (current === undefined)
      throw new ProblemError(401, "Unauthorized", "The installation is not active.");
    return c.json(
      {
        device_id: current.id,
        state: current.state,
        verified: current.verified,
        verification_sent: verificationSent,
      },
      200,
    );
  });

  app.openapi(verifyRoute, async (c) => {
    const session = c.get("session");
    const { id } = c.req.valid("param");
    if (id !== session.installationId) throw new ProblemError(404, "Not Found");
    const { code } = c.req.valid("json");
    // Limit attempts per session so repeated wrong codes from a leaked session cannot block
    // verification in the owner's other sessions.
    await enforceRateLimit(
      c.env.INSTALLATION_RATE_LIMITER,
      `device-verification:${session.sessionId}`,
    );
    const db = createDb(c.env.DB);
    const device = await findInstallationDevice(db, session);
    if (device === undefined) throw new ProblemError(404, "Not Found");
    const confirmed = await markDeviceVerified(db, {
      accountId: session.accountId,
      deviceId: device.id,
      codeHash: await hashBearerToken(code),
    });
    if (!confirmed)
      throw new ProblemError(422, "Unprocessable Content", "The verification code is invalid.");
    return c.json({ device_id: device.id, state: device.state, verified: true }, 200);
  });

  app.openapi(disableRoute, async (c) => {
    const session = c.get("session");
    const { id } = c.req.valid("param");
    if (id !== session.installationId) throw new ProblemError(404, "Not Found");
    await enforceRateLimit(
      c.env.INSTALLATION_RATE_LIMITER,
      `device-disable:${session.installationId}`,
    );
    const db = createDb(c.env.DB);
    const device = await findInstallationDevice(db, session);
    if (
      device === undefined ||
      !(await disableDeviceByUser(db, { accountId: session.accountId, deviceId: device.id }))
    )
      throw new ProblemError(404, "Not Found");
    return c.body(null, 204);
  });
}
