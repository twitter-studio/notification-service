import type { createApp } from "./app";

/**
 * OpenAPI 3.1 specification for the public API (design §4). Generate the app's Swift client from
 * it (IOS-002). Keep it in openapi.json and compare it in tests. Avoid exposing a Worker endpoint
 * that reveals API structure.
 */
export function openApiDocument(app: ReturnType<typeof createApp>) {
  return app.getOpenAPI31Document({
    openapi: "3.1.0",
    info: {
      title: "notification-service",
      version: "1",
      description: "Tweetbox notification relay API (twitter-studio/notification-service).",
    },
  });
}
