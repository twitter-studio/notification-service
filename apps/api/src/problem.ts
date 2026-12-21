import type { Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";

/** RFC 9457 problem details for all error responses (design §4). */
export type Problem = {
  type: string;
  title: string;
  status: ContentfulStatusCode;
  detail?: string;
  request_id: string;
};

export function problem(
  c: Context,
  status: ContentfulStatusCode,
  title: string,
  detail?: string,
  headers: Record<string, string> = {},
): Response {
  const body: Problem = {
    type: "about:blank",
    title,
    status,
    ...(detail === undefined ? {} : { detail }),
    request_id: c.get("requestId"),
  };
  return c.body(JSON.stringify(body), status, {
    ...headers,
    "Content-Type": "application/problem+json",
  });
}

/**
 * Typed zod-openapi routes return only their declared success responses. Throw this error so
 * onError in app.ts can produce a problem+json response.
 */
export class ProblemError extends Error {
  override name = "ProblemError";
  constructor(
    readonly status: ContentfulStatusCode,
    readonly title: string,
    readonly detail?: string,
    readonly headers: Record<string, string> = {},
  ) {
    super(title);
  }
}
