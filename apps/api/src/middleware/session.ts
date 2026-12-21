import { createDb, findActiveSession } from "@notification-service/db";
import { createMiddleware } from "hono/factory";
import type { SessionEnv } from "../app";
import { problem } from "../problem";
import { appAttestPolicy } from "../security/app-attest/registration";
import { hashBearerToken } from "../security/bearer";

import { authenticationSourceKey, enforceRateLimit } from "../security/rate-limit";

const SESSION_TOKEN = /^Bearer (tss_[A-Za-z0-9_-]{43})$/;

/**
 * Verify the account session (`Authorization: Bearer tss_…`) and store it in `c.get("session")`.
 * Return 401 on failure.
 */
export const requireSession = createMiddleware<SessionEnv>(async (c, next) => {
  await enforceRateLimit(c.env.AUTH_RATE_LIMITER, authenticationSourceKey(c.req.raw));
  const policy = appAttestPolicy(c.env);
  const token = SESSION_TOKEN.exec(c.req.header("Authorization") ?? "")?.[1];
  const session =
    token === undefined
      ? undefined
      : await findActiveSession(
          createDb(c.env.DB),
          await hashBearerToken(token),
          new Date(),
          policy.mode !== "invite_only" ? policy : undefined,
        );
  if (session === undefined) {
    c.header("WWW-Authenticate", 'Bearer realm="notification-service"');
    return problem(c, 401, "Unauthorized");
  }
  c.set("session", session);
  await next();
});
