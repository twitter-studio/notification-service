import { z } from "@hono/zod-openapi";

// Shared OpenAPI components.

const ProblemSchema = z
  .object({
    type: z.string(),
    title: z.string(),
    status: z.number().int(),
    detail: z.string().optional(),
    request_id: z.string(),
  })
  .openapi("Problem");

export const problemResponse = (description: string) => ({
  description,
  content: { "application/problem+json": { schema: ProblemSchema } },
});

/** Retryable error. The delay depends on the route and failure, so return it in Retry-After. */
export const retryableProblemResponse = (description: string) => ({
  ...problemResponse(description),
  headers: {
    "Retry-After": {
      description: "Seconds to wait before retrying",
      required: true,
      schema: { type: "integer" as const, minimum: 0 },
    },
  },
});

/** Errors common to all routes. */
export const commonProblems = {
  400: problemResponse("Invalid JSON body"),
  413: problemResponse("Request body exceeds 4 KiB"),
  415: problemResponse("Content-Type must be application/json"),
  422: problemResponse("Invalid input"),
  429: retryableProblemResponse("Rate limit exceeded"),
  500: problemResponse("Internal server error"),
};

const SESSION_UNAUTHORIZED =
  "Missing or invalid session. The response includes WWW-Authenticate. Renew the session";

/** Errors for routes requiring an account session. */
export const sessionProblems = {
  401: problemResponse(SESSION_UNAUTHORIZED),
};

/** Errors for routes requiring both a session and a device key signature. */
export const signedSessionProblems = {
  401: problemResponse(
    `${SESSION_UNAUTHORIZED}. Without WWW-Authenticate, the challenge or signature is invalid or the installation is unavailable. Renewing the session will not help`,
  ),
};

/**
 * Accept the exact lowercase UUID returned by the server. Normalizing case here would change
 * installation IDs in signed messages, which we verify as sent.
 */
export const idSchema = (description: string) =>
  z.uuid().openapi({
    description: `${description}. Send the exact lowercase UUID returned by the server`,
  });

/**
 * Request body for routes that verify a device key signature. Use a challenge issued for the
 * intended operation.
 */
export const InstallationProofSchema = z
  .object({ challenge: z.string().max(512), signature: z.string().max(128) })
  .openapi("InstallationProof");
