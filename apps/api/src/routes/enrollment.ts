import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import {
  createDb,
  createSession,
  enrollInstallation,
  findActiveInstallation,
  findInstallationByPublicKey,
  isUniqueViolation,
} from "@notification-service/db";
import type { Context } from "hono";
import type { AppEnv } from "../app";
import { enrollmentPermission } from "../operations";
import { ProblemError } from "../problem";
import {
  AppAttestProof,
  type AppAttestVerifier,
  appAttestPolicy,
  registrationProof,
} from "../security/app-attest/registration";
import { constantTimeEquals, hashBearerToken, newBearerToken } from "../security/bearer";
import {
  challengeKeyFromEnv,
  InvalidChallengeError,
  issueChallenge,
  verifyChallenge,
} from "../security/challenge";
import {
  enrollmentMessage,
  InvalidInstallationKeyError,
  parseInstallationPublicKey,
  sessionMessage,
  verifyInstallationSignature,
} from "../security/installation-key";
import { clientAddressKey, enforceRateLimit } from "../security/rate-limit";
import { commonProblems, idSchema, problemResponse } from "./openapi";

// Device enrollment and session renewal (steps 1–3 in design §3, ADR-0006).

/** Short session lifetime. Renew by signing with the device key. */
export const SESSION_TTL_MS = 60 * 60 * 1000;

const SessionSchema = z.object({ token: z.string(), expires_at: z.string() }).openapi("Session");

const challengeRoute = createRoute({
  method: "post",
  path: "/v1/enrollments/challenge",
  operationId: "issueChallenge",
  summary:
    "Issue a challenge for the device key to sign during enrollment, session renewal, relay credential rotation, or device registration",
  request: {
    body: {
      required: true,
      content: {
        "application/json": {
          schema: z
            .object({
              purpose: z.enum([
                "enroll",
                "session",
                "relay_credential",
                "device",
                "delete_account",
              ]),
            })
            .openapi("ChallengeRequest"),
        },
      },
    },
  },
  responses: {
    200: {
      description: "Single-use challenge valid for five minutes",
      content: {
        "application/json": {
          schema: z.object({ challenge: z.string(), expires_at: z.string() }).openapi("Challenge"),
        },
      },
    },
    ...commonProblems,
  },
});

const enrollRoute = createRoute({
  method: "post",
  path: "/v1/enrollments",
  operationId: "enroll",
  summary: "Enroll a device and create an account, a session, and a relay credential",
  request: {
    body: {
      required: true,
      content: {
        "application/json": {
          schema: z
            .object({
              challenge: z.string().max(512),
              public_key: z.string().max(128),
              signature: z.string().max(128),
              invite_code: z.string().max(256).optional(),
              app_attest: AppAttestProof.optional(),
            })
            .openapi("EnrollmentRequest"),
        },
      },
    },
  },
  responses: {
    201: {
      description:
        "Enrollment succeeded. Only this response contains the relay secret (relay_secret)",
      content: {
        "application/json": {
          schema: z
            .object({
              account_id: z.string(),
              installation_id: z.string(),
              session: SessionSchema,
              relay_secret: z.string(),
              /** Relay credential ID used for rotation and revocation (AUTH-002). */
              relay_credential_id: z.string(),
            })
            .openapi("Enrollment"),
        },
      },
    },
    200: {
      description:
        "Key already enrolled. Returns only a session. Rotate the relay credential to obtain a new one (AUTH-002)",
      content: {
        "application/json": {
          schema: z
            .object({ account_id: z.string(), installation_id: z.string(), session: SessionSchema })
            .openapi("ExistingEnrollment"),
        },
      },
    },
    401: problemResponse("Invalid challenge or signature"),
    403: problemResponse(
      "Enrollment closed, incorrect invite code, or key associated with a revoked installation or disabled account",
    ),
    428: problemResponse("This installation requires initial App Attest verification"),
    409: problemResponse("Challenge already used"),
    ...commonProblems,
  },
});

const sessionRoute = createRoute({
  method: "post",
  path: "/v1/sessions",
  operationId: "createSession",
  summary: "Renew a session with a device key signature",
  request: {
    body: {
      required: true,
      content: {
        "application/json": {
          schema: z
            .object({
              installation_id: idSchema("Installation ID"),
              app_attest: AppAttestProof.optional(),
              challenge: z.string().max(512),
              signature: z.string().max(128),
            })
            .openapi("SessionRequest"),
        },
      },
    },
  },
  responses: {
    201: {
      description: "Session",
      content: {
        "application/json": {
          schema: z.object({ session: SessionSchema }).openapi("SessionResult"),
        },
      },
    },
    401: problemResponse("Invalid challenge, installation, or signature"),
    428: problemResponse("This installation requires initial App Attest verification"),
    409: problemResponse("Challenge already used"),
    ...commonProblems,
  },
});

async function newSession(now: Date) {
  const token = newBearerToken("session");
  const expiresAt = new Date(now.getTime() + SESSION_TTL_MS);
  return { token, expiresAt, record: { tokenHash: await hashBearerToken(token), expiresAt } };
}

/**
 * Invite codes need at least 16 random bytes (128 bits) encoded as Base64URL (22 or more
 * characters) to resist guessing. Validation checks only the format. The owner's procedure ensures
 * randomness (ADR-0006).
 */
const INVITE_CODE_SHAPE = /^[A-Za-z0-9_-]{22,}$/;

/**
 * Use the P-256 generator point for missing installations to run the same verification work and
 * avoid revealing existence through timing.
 */
const UNKNOWN_INSTALLATION_KEY = parseInstallationPublicKey(
  "BGsX0fLhLEJH-Lzm5WOkQPJ3A32BLeszoPShOUXYmMKWT-NC4v4af5uO5-tKfA-eFivOM1drMV7Oy7ZAaDe_UfU",
);

/**
 * For the prototype, reject enrollment when `ENROLLMENT_INVITE_CODE` is missing or short
 * (ADR-0006). Return the same response as an incorrect code to conceal whether the secret is
 * configured.
 */
async function checkInvite(
  c: Context<AppEnv>,
  inviteCode: string,
  warnings: { shortInviteCode: boolean },
): Promise<void> {
  const expected = c.env.ENROLLMENT_INVITE_CODE ?? "";
  const open = INVITE_CODE_SHAPE.test(expected);
  if (expected.length > 0 && !open && !warnings.shortInviteCode) {
    // Omit the value and log once per app instance (isolate) to prevent log flooding.
    warnings.shortInviteCode = true;
    console.error(JSON.stringify({ event: "enrollment_invite_code_too_short" }));
  }
  // Compare even when enrollment is closed to avoid leaking secret configuration through timing.
  const matches = await constantTimeEquals(inviteCode, expected);
  if (!open || !matches) throw new ProblemError(403, "Forbidden", "Enrollment is not available.");
}

export function registerEnrollment(app: OpenAPIHono<AppEnv>, verifier: AppAttestVerifier) {
  /**
   * Track whether this app instance has logged a configuration error. Production runs one instance
   * per isolate.
   */
  const warnings = { shortInviteCode: false };

  app.openapi(challengeRoute, async (c) => {
    await enforceRateLimit(c.env.CLIENT_RATE_LIMITER, clientAddressKey(c.req.raw));
    const { purpose } = c.req.valid("json");
    const issued = await issueChallenge(await challengeKeyFromEnv(c.env), purpose);
    return c.json({ challenge: issued.challenge, expires_at: issued.expiresAt.toISOString() }, 200);
  });

  app.openapi(enrollRoute, async (c) => {
    await enforceRateLimit(c.env.CLIENT_RATE_LIMITER, clientAddressKey(c.req.raw));
    const body = c.req.valid("json");
    const permission = await enrollmentPermission(c.env, body.invite_code ?? "");
    if (permission === undefined) {
      throw new ProblemError(403, "Forbidden", "Enrollment is not available.");
    }
    const trialClaim = permission.kind === "trial" ? permission.claim : undefined;
    function checkTrialDeadline() {
      if (trialClaim !== undefined && trialClaim.expiresAt.getTime() <= Date.now())
        throw new ProblemError(403, "Forbidden", "Enrollment is not available.");
    }
    if (appAttestPolicy(c.env).mode !== "required")
      await checkInvite(c, body.invite_code ?? "", warnings);

    const now = new Date();
    let challenge: { nonce: string; expiresAt: Date };
    let publicKey: Uint8Array<ArrayBuffer>;
    try {
      challenge = await verifyChallenge(
        await challengeKeyFromEnv(c.env),
        body.challenge,
        "enroll",
        now,
      );
      publicKey = parseInstallationPublicKey(body.public_key);
    } catch (error) {
      if (error instanceof InvalidChallengeError)
        throw new ProblemError(401, "Unauthorized", "The challenge is invalid.");
      if (error instanceof InvalidInstallationKeyError)
        throw new ProblemError(422, "Unprocessable Content", "The public key is invalid.");
      throw error;
    }
    if (
      !(await verifyInstallationSignature(
        publicKey,
        enrollmentMessage(body.challenge, body.public_key),
        body.signature,
      ))
    ) {
      throw new ProblemError(401, "Unauthorized", "The signature is invalid.");
    }

    const db = createDb(c.env.DB);
    const existing = await findInstallationByPublicKey(db, body.public_key);
    const attestation = await registrationProof({
      proof: body.app_attest,
      existing: existing?.attestation,
      clientData: enrollmentMessage(body.challenge, body.public_key),
      env: c.env,
      now,
      verifier,
    });
    const relaySecret = newBearerToken("relay");
    const session = await newSession(now);
    const relaySecretHash = await hashBearerToken(relaySecret);
    checkTrialDeadline();
    try {
      const enrolled =
        existing?.accountId !== undefined
          ? { created: false as const, accountId: existing.accountId, installationId: existing.id }
          : await enrollInstallation(
              db,
              {
                publicKey: body.public_key,
                ...(attestation.kind === "initial" ? { attestation: attestation.value } : {}),
                relaySecretHash,
                challenge,
                ...(trialClaim === undefined ? {} : { trialClaim }),
                session: session.record,
              },
              now,
            );
      const sessionBody = { token: session.token, expires_at: session.expiresAt.toISOString() };
      if (enrolled.created) {
        return c.json(
          {
            account_id: enrolled.accountId,
            installation_id: enrolled.installationId,
            session: sessionBody,
            relay_secret: relaySecret,
            relay_credential_id: enrolled.relayCredentialId,
          },
          201,
        );
      }
      // Re-enrollment with the same key can follow a lost response. The signature proves
      // ownership, so issue only a session. Share the per-installation limit with session renewal
      // to prevent bypass.
      await enforceRateLimit(
        c.env.INSTALLATION_RATE_LIMITER,
        `installation:${enrolled.installationId}`,
      );
      checkTrialDeadline();
      const sessionId = await createSession(
        db,
        {
          accountId: enrolled.accountId,
          installationId: enrolled.installationId,
          attestation,
          challenge,
          session: session.record,
        },
        now,
      );
      if (sessionId === undefined)
        throw new ProblemError(401, "Unauthorized", "The installation is not active.");
      return c.json(
        {
          account_id: enrolled.accountId,
          installation_id: enrolled.installationId,
          session: sessionBody,
        },
        200,
      );
    } catch (error) {
      if (isUniqueViolation(error, "installation_attestations.key_id"))
        throw new ProblemError(401, "Unauthorized", "The credentials are invalid.");
      if (isUniqueViolation(error, "used_challenges.nonce"))
        throw new ProblemError(409, "Conflict", "The challenge has already been used.");
      if (isUniqueViolation(error, "installations.public_key")) {
        // This key belongs to a revoked installation or disabled account. Account deletion removes
        // installation rows, allowing the key to enroll a new account (ADR-0006).
        throw new ProblemError(403, "Forbidden", "The installation key cannot be enrolled.");
      }
      throw error;
    }
  });

  app.openapi(sessionRoute, async (c) => {
    await enforceRateLimit(c.env.CLIENT_RATE_LIMITER, clientAddressKey(c.req.raw));
    const body = c.req.valid("json");
    const now = new Date();
    let challenge: { nonce: string; expiresAt: Date };
    try {
      challenge = await verifyChallenge(
        await challengeKeyFromEnv(c.env),
        body.challenge,
        "session",
        now,
      );
    } catch (error) {
      if (error instanceof InvalidChallengeError)
        throw new ProblemError(401, "Unauthorized", "The challenge is invalid.");
      throw error;
    }
    const db = createDb(c.env.DB);
    const installation = await findActiveInstallation(db, body.installation_id);
    // Missing installations and invalid signatures return the same response to prevent ID
    // enumeration. Verify with a fixed key when missing to keep timing consistent.
    const verified = await verifyInstallationSignature(
      installation === undefined
        ? UNKNOWN_INSTALLATION_KEY
        : parseInstallationPublicKeyOrEmpty(installation.publicKey),
      sessionMessage(body.challenge, body.installation_id),
      body.signature,
    );
    if (installation === undefined || !verified)
      throw new ProblemError(401, "Unauthorized", "The credentials are invalid.");
    // Limit renewals from devices holding the key. Count only verified signatures so others cannot
    // exhaust the quota.
    await enforceRateLimit(c.env.INSTALLATION_RATE_LIMITER, `installation:${body.installation_id}`);

    const attestation = await registrationProof({
      proof: body.app_attest,
      existing: installation.attestation,
      clientData: sessionMessage(body.challenge, body.installation_id),
      env: c.env,
      now,
      verifier,
    });
    const session = await newSession(now);
    try {
      const sessionId = await createSession(
        db,
        {
          accountId: installation.accountId,
          installationId: body.installation_id,
          attestation,
          challenge,
          session: session.record,
        },
        now,
      );
      if (sessionId === undefined)
        throw new ProblemError(401, "Unauthorized", "The credentials are invalid.");
    } catch (error) {
      if (isUniqueViolation(error, "installation_attestations.key_id"))
        throw new ProblemError(401, "Unauthorized", "The credentials are invalid.");
      if (isUniqueViolation(error, "used_challenges.nonce"))
        throw new ProblemError(409, "Conflict", "The challenge has already been used.");
      throw error;
    }
    return c.json(
      { session: { token: session.token, expires_at: session.expiresAt.toISOString() } },
      201,
    );
  });
}

/**
 * Read the public key validated during enrollment. On failure, use an empty value so signature
 * verification fails.
 */
function parseInstallationPublicKeyOrEmpty(encoded: string): Uint8Array<ArrayBuffer> {
  try {
    return parseInstallationPublicKey(encoded);
  } catch {
    return new Uint8Array(0);
  }
}
