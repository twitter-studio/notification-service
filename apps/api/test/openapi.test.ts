import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app";
import { openApiDocument } from "../src/openapi";
import { jsonHeaders } from "./helpers/http";

describe("OpenAPI specification", () => {
  it("always returns a device after successful verification and allows null only in settings", () => {
    const schemas = openApiDocument(createApp()).components?.schemas;
    expect(schemas?.Device).toMatchObject({ type: "object" });
    expect(schemas?.NotificationSettings).toMatchObject({
      properties: { device: { type: ["object", "null"] } },
    });
  });

  it("matches the checked-in openapi.json (regenerate with pnpm --filter @notification-service/api openapi)", async () => {
    const document = openApiDocument(createApp());

    await expect(`${JSON.stringify(document, null, 2)}\n`).toMatchFileSnapshot("../openapi.json");
  });

  it("declares security schemes for session and relay credential routes", () => {
    const { paths = {} } = openApiDocument(createApp());
    const security = (path: string, method: string) =>
      (paths[path] as Record<string, { security?: unknown }> | undefined)?.[method]?.security;

    expect(security("/v1/relay-credentials/rotate", "post")).toEqual([{ session: [] }]);
    expect(security("/v1/relay-credentials/{id}", "delete")).toEqual([{ session: [] }]);
    expect(security("/v1/devices/{id}", "put")).toEqual([{ session: [] }]);
    expect(security("/v1/devices/{id}/verification", "post")).toEqual([{ session: [] }]);
    expect(security("/v1/devices/{id}", "delete")).toEqual([{ session: [] }]);
    expect(security("/v1/settings", "get")).toEqual([{ session: [] }]);
    expect(security("/v1/account", "delete")).toEqual([{ session: [] }]);
    expect(security("/v1/notifications/test", "post")).toEqual([{ session: [] }]);
    expect(security("/v1/notifications", "post")).toEqual([{ relay: [] }]);
    expect(security("/v1/enrollments", "post")).toBeUndefined();
  });

  it("documents authentication on exactly the routes returning 401 without Authorization", async () => {
    const app = createApp();
    const { paths = {} } = openApiDocument(app);
    const operations = Object.entries(paths).flatMap(([path, methods]) =>
      Object.entries(methods as Record<string, { security?: unknown }>).map(
        ([method, operation]) => ({
          path,
          method,
          documented: operation.security !== undefined,
        }),
      ),
    );

    const results = await Promise.all(
      operations.map(async ({ path, method, documented }) => {
        const response = await app.request(
          `https://notification.test${path.replaceAll("{id}", crypto.randomUUID())}`,
          {
            method: method.toUpperCase(),
            headers: jsonHeaders(),
            body: method === "get" || method === "delete" ? null : "{}",
          },
          env,
        );
        return {
          operation: `${method.toUpperCase()} ${path}`,
          documented,
          unauthorized: response.status === 401,
          challenged: response.headers.has("WWW-Authenticate"),
        };
      }),
    );

    expect(operations.length).toBeGreaterThan(0);
    for (const result of results)
      expect(result).toEqual({
        operation: result.operation,
        documented: result.unauthorized,
        unauthorized: result.unauthorized,
        challenged: result.unauthorized,
      });
  });
});
