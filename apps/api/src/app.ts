import { OpenAPIHono } from "@hono/zod-openapi";
import type { ActiveRelayCredential, ActiveSession } from "@notification-service/db";
import { bodyLimit } from "hono/body-limit";
import { createMiddleware } from "hono/factory";
import { HTTPException } from "hono/http-exception";
import {
  type DeviceVerificationSender,
  notConfiguredVerificationSender,
} from "./devices/verification";
import { notConfiguredPushGateway, type PushGateway } from "./notifications/push";
import { ProblemError, problem } from "./problem";
import { registerRelayCredentials } from "./routes/credentials";
import { registerDevices } from "./routes/devices";
import { registerEnrollment } from "./routes/enrollment";
import { registerHealth } from "./routes/health";
import { registerNotifications, SEND_BUDGET_MS } from "./routes/notifications";
import { registerSettings } from "./routes/settings";
import type { AppAttestVerifier } from "./security/app-attest/registration";
import { appleAppAttest } from "./security/app-attest/verifier";
import { recordTelemetry } from "./telemetry";

export type AppEnv = { Bindings: Env; Variables: { requestId: string } };

/** Only routes with `requireSession` can use `c.get("session")`. */
export type SessionEnv = {
  Bindings: Env;
  Variables: { requestId: string; session: ActiveSession };
};

/**
 * Only routes with `requireRelayCredential` can use `c.get("relayCredential")`. It alone
 * determines the destination account.
 */
export type RelayEnv = {
  Bindings: Env;
  Variables: { requestId: string; relayCredential: ActiveRelayCredential };
};

/** Request body size limit (design §4). */
export const MAX_BODY_BYTES = 4 * 1024;
export const MAX_ENROLLMENT_BODY_BYTES = 96 * 1024;
export const MAX_SESSION_BODY_BYTES = 16 * 1024;

/**
 * Titles for Hono HTTPExceptions, such as 400 for malformed JSON and 415 for an unsupported
 * Content-Type.
 */
const CLIENT_ERROR_TITLES: Partial<Record<number, string>> = {
  400: "Bad Request",
  401: "Unauthorized",
  403: "Forbidden",
  404: "Not Found",
  405: "Method Not Allowed",
  413: "Content Too Large",
  415: "Unsupported Media Type",
  429: "Too Many Requests",
};

const requestId = createMiddleware<AppEnv>(async (c, next) => {
  // Ignore the caller's X-Request-Id so callers cannot make their logs look like another
  // request's.
  const id = crypto.randomUUID();
  c.set("requestId", id);
  await next();
  c.header("X-Request-Id", id);
  recordTelemetry({ event: "http_request", request_id: id, status: c.res.status });
});

export type AppOptions = {
  appAttestVerifier?: AppAttestVerifier;
  /**
   * Send device verification pushes. The entry point supplies APNs and tests can substitute a
   * sender. Disabled by default.
   */
  sendDeviceVerification?: DeviceVerificationSender;
  /**
   * Send device notifications. The entry point supplies APNs and tests can substitute a sender.
   * Disabled by default.
   */
  push?: PushGateway;
  /** Per-event device delivery deadline in milliseconds. Tests can shorten it. */
  relaySendBudgetMs?: number;
};

export function createApp(options: AppOptions = {}) {
  const app = new OpenAPIHono<AppEnv>({
    // Return 422 problem+json for validation errors. Omit individual errors to avoid echoing
    // input.
    defaultHook: (result, c) => {
      if (!result.success)
        return problem(c, 422, "Unprocessable Content", "The request body is invalid.");
    },
  });
  app.use(requestId);
  // Responses contain sessions, relay credentials, and challenges. Keep them out of intermediary
  // and browser caches.
  app.use("/v1/*", async (c, next) => {
    await next();
    c.header("Cache-Control", "no-store");
  });
  app.use("/v1/*", (c, next) =>
    bodyLimit({
      maxSize:
        c.req.path === "/v1/enrollments"
          ? MAX_ENROLLMENT_BODY_BYTES
          : c.req.path === "/v1/sessions"
            ? MAX_SESSION_BODY_BYTES
            : MAX_BODY_BYTES,
      onError: (context) => problem(context, 413, "Content Too Large"),
    })(c, next),
  );
  // Both OpenAPI security schemes use the Authorization header with a bearer token.
  app.openAPIRegistry.registerComponent("securitySchemes", "session", {
    type: "http",
    scheme: "bearer",
    description: "Account session (tss_…, valid for one hour, ADR-0006)",
  });
  app.openAPIRegistry.registerComponent("securitySchemes", "relay", {
    type: "http",
    scheme: "bearer",
    description: "Relay credential used by the user's Worker (tsr_…, ADR-0007)",
  });
  registerHealth(app);
  registerEnrollment(app, options.appAttestVerifier ?? appleAppAttest);
  registerRelayCredentials(app);
  registerSettings(app, options.push ?? notConfiguredPushGateway);
  registerDevices(app, options.sendDeviceVerification ?? notConfiguredVerificationSender);
  registerNotifications(
    app,
    options.push ?? notConfiguredPushGateway,
    options.relaySendBudgetMs ?? SEND_BUDGET_MS,
  );

  app.notFound((c) => problem(c, 404, "Not Found"));
  app.onError((error, c) => {
    if (error instanceof ProblemError)
      return problem(c, error.status, error.title, error.detail, error.headers);
    // For Hono input errors such as invalid JSON or Content-Type, return only the status title.
    // Omit the message.
    if (error instanceof HTTPException && error.status < 500)
      return problem(c, error.status, CLIENT_ERROR_TITLES[error.status] ?? "Bad Request");
    // External API errors may include tokens or secrets. Keep error messages out of responses and
    // logs.
    console.error(
      JSON.stringify({
        event: "unhandled_error",
        request_id: c.get("requestId"),
      }),
    );
    return problem(c, 500, "Internal Server Error");
  });
  return app;
}
