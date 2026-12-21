import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import type { AppEnv } from "../app";

const HealthSchema = z.object({ status: z.literal("ok") }).openapi("Health");

const route = createRoute({
  method: "get",
  path: "/health",
  operationId: "getHealth",
  summary: "Check service health",
  responses: {
    200: {
      description: "Service is running",
      content: { "application/json": { schema: HealthSchema } },
    },
  },
});

// Return only status. Versions, settings, and secret availability could reveal the deployment
// configuration.
export function registerHealth(app: OpenAPIHono<AppEnv>) {
  app.openapi(route, (c) => c.json({ status: "ok" as const }, 200));
}
