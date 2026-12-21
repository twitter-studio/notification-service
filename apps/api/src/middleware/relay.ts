import {
  createDb,
  findActiveRelayCredential,
  markRelayCredentialUsed,
} from "@notification-service/db";
import { createMiddleware } from "hono/factory";
import type { RelayEnv } from "../app";
import { problem } from "../problem";
import { hashBearerToken } from "../security/bearer";

import { authenticationSourceKey, enforceRateLimit } from "../security/rate-limit";

const RELAY_TOKEN = /^Bearer (tsr_[A-Za-z0-9_-]{43})$/;

/**
 * Verify the relay credential (`Authorization: Bearer tsr_…`), store it in
 * `c.get("relayCredential")`, or return 401 on failure. The credential alone determines the
 * destination account (ADR-0001). Use the token hash for indexed lookup. The random 256-bit token
 * remains impractical to recover even if timing reveals part of the hash.
 */
export const requireRelayCredential = createMiddleware<RelayEnv>(async (c, next) => {
  await enforceRateLimit(c.env.AUTH_RATE_LIMITER, authenticationSourceKey(c.req.raw));
  const token = RELAY_TOKEN.exec(c.req.header("Authorization") ?? "")?.[1];
  const db = createDb(c.env.DB);
  const credential =
    token === undefined
      ? undefined
      : await findActiveRelayCredential(db, await hashBearerToken(token));
  if (credential === undefined) {
    c.header("WWW-Authenticate", 'Bearer realm="notification-service"');
    return problem(c, 401, "Unauthorized");
  }
  // Record last use at most once per hour to identify unused credentials. Do not delay the
  // response or block the relay on failure.
  const marking = markRelayCredentialUsed(db, {
    accountId: credential.accountId,
    credentialId: credential.id,
  }).catch(() => {
    console.error(
      JSON.stringify({
        event: "relay_credential_mark_used_failed",
        request_id: c.get("requestId"),
      }),
    );
  });
  try {
    c.executionCtx.waitUntil(marking);
  } catch {
    // Without an execution context, as in test calls to app.request, wait for the write.
    await marking;
  }
  c.set("relayCredential", credential);
  await next();
});
