import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import {
  createDb,
  findActiveInstallation,
  isUniqueViolation,
  revokeRelayCredential,
  rotateRelayCredential,
} from "@notification-service/db";
import type { AppEnv } from "../app";
import { requireSession } from "../middleware/session";
import { ProblemError } from "../problem";
import { hashBearerToken, newBearerToken } from "../security/bearer";
import { challengeKeyFromEnv, InvalidChallengeError, verifyChallenge } from "../security/challenge";
import {
  parseInstallationPublicKey,
  relayCredentialMessage,
  verifyInstallationSignature,
} from "../security/installation-key";
import { enforceRateLimit } from "../security/rate-limit";
import {
  commonProblems,
  InstallationProofSchema,
  idSchema,
  problemResponse,
  sessionProblems,
  signedSessionProblems,
} from "./openapi";

// Relay credential rotation and revocation (design §4, AUTH-002, ADR-0007).

const rotateRoute = createRoute({
  method: "post",
  path: "/v1/relay-credentials/rotate",
  operationId: "rotateRelayCredential",
  middleware: [requireSession] as const,
  security: [{ session: [] }],
  summary:
    "Rotate relay credentials, revoke all previous credentials, and return the new secret only in this response",
  request: {
    body: { required: true, content: { "application/json": { schema: InstallationProofSchema } } },
  },
  responses: {
    201: {
      description: "New relay credential",
      content: {
        "application/json": {
          schema: z
            .object({ relay_credential_id: z.string(), relay_secret: z.string() })
            .openapi("RelayCredential"),
        },
      },
    },
    ...signedSessionProblems,
    409: problemResponse("Challenge already used"),
    ...commonProblems,
  },
});

const revokeRoute = createRoute({
  method: "delete",
  path: "/v1/relay-credentials/{id}",
  operationId: "revokeRelayCredential",
  middleware: [requireSession] as const,
  security: [{ session: [] }],
  summary: "Revoke a relay credential",
  request: { params: z.object({ id: idSchema("Relay credential ID") }) },
  responses: {
    204: { description: "Credential revoked" },
    ...sessionProblems,
    404: problemResponse("No active credential with this ID for the account"),
    ...commonProblems,
  },
});

export function registerRelayCredentials(app: OpenAPIHono<AppEnv>) {
  app.openapi(rotateRoute, async (c) => {
    const session = c.get("session");
    const body = c.req.valid("json");
    const now = new Date();
    let challenge: { nonce: string; expiresAt: Date };
    try {
      challenge = await verifyChallenge(
        await challengeKeyFromEnv(c.env),
        body.challenge,
        "relay_credential",
        now,
      );
    } catch (error) {
      if (error instanceof InvalidChallengeError)
        throw new ProblemError(401, "Unauthorized", "The challenge is invalid.");
      throw error;
    }
    const db = createDb(c.env.DB);
    const installation = await findActiveInstallation(db, session.installationId);
    const verified =
      installation !== undefined &&
      installation.accountId === session.accountId &&
      (await verifyInstallationSignature(
        parseInstallationPublicKey(installation.publicKey),
        relayCredentialMessage(body.challenge, session.installationId),
        body.signature,
      ));
    if (!verified) throw new ProblemError(401, "Unauthorized", "The signature is invalid.");
    // Count after signature verification. Use a separate limit from session-only revocation so a
    // leaked session cannot exhaust the rotation quota.
    await enforceRateLimit(
      c.env.INSTALLATION_RATE_LIMITER,
      `relay-credential-rotate:${session.installationId}`,
    );

    const relaySecret = newBearerToken("relay");
    let rotation: Awaited<ReturnType<typeof rotateRelayCredential>>;
    try {
      rotation = await rotateRelayCredential(
        db,
        {
          accountId: session.accountId,
          installationId: session.installationId,
          challenge,
          secretHash: await hashBearerToken(relaySecret),
        },
        now,
      );
    } catch (error) {
      if (isUniqueViolation(error, "used_challenges.nonce"))
        throw new ProblemError(409, "Conflict", "The challenge has already been used.");
      throw error;
    }
    if (rotation.kind === "rejected") {
      // If the installation is still active, the hourly issuance limit was reached.
      if ((await findActiveInstallation(db, session.installationId)) === undefined)
        throw new ProblemError(401, "Unauthorized", "The installation is not active.");
      throw new ProblemError(429, "Too Many Requests", undefined, { "Retry-After": "3600" });
    }
    return c.json({ relay_credential_id: rotation.credentialId, relay_secret: relaySecret }, 201);
  });

  app.openapi(revokeRoute, async (c) => {
    const session = c.get("session");
    const { id } = c.req.valid("param");
    // Keep revocation separate so the owner can still rotate credentials to revoke old ones after
    // hitting this limit.
    await enforceRateLimit(
      c.env.INSTALLATION_RATE_LIMITER,
      `relay-credential-revoke:${session.installationId}`,
    );
    const revoked = await revokeRelayCredential(createDb(c.env.DB), {
      accountId: session.accountId,
      credentialId: id,
    });
    if (!revoked) throw new ProblemError(404, "Not Found");
    return c.body(null, 204);
  });
}
