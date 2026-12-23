import openapi from "../../openapi.json";

export type Schema = {
  $ref?: string;
  type?: string | string[];
  properties?: Record<string, Schema>;
  required?: string[];
  additionalProperties?: boolean;
  enum?: unknown[];
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  pattern?: string;
  format?: string;
  description?: string;
};
type Content = Record<string, { schema: Schema }>;
export type Operation = {
  method: string;
  path: string;
  security?: Record<string, unknown>[];
  requestBody?: { content: Content };
  responses: Record<
    string,
    { content?: Content; headers?: Record<string, { required?: boolean; schema: Schema }> }
  >;
};

export const operations: Operation[] = Object.entries(openapi.paths).flatMap(([path, methods]) =>
  Object.entries(methods as unknown as Record<string, Omit<Operation, "method" | "path">>).map(
    ([method, operation]) => ({ ...operation, method: method.toUpperCase(), path }),
  ),
);

export function resolve(schema: Schema): Schema {
  if (schema.$ref === undefined) return schema;
  const name = schema.$ref.replace("#/components/schemas/", "");
  const found = (openapi.components.schemas as Record<string, Schema>)[name];
  if (!found) throw new Error(`No schema ${schema.$ref}`);
  return found;
}

const known = new Set<string>([
  "$ref",
  "type",
  "properties",
  "required",
  "additionalProperties",
  "enum",
  "minLength",
  "maxLength",
  "minimum",
  "pattern",
  "format",
  "description",
]);
const formats: Record<string, RegExp> = {
  uuid: /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i,
  "date-time": /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/,
};
const typeOf = (value: unknown) => {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return Number.isInteger(value) ? "integer" : typeof value;
};

/** How the value differs from the schema. `isStrict` also rejects fields that the schema does not name. */
export function violations(input: Schema, value: unknown, isStrict = false, at = "$"): string[] {
  const schema = resolve(input);
  // A keyword that this ignored would make the check look stricter than it is.
  for (const keyword of Object.keys(schema))
    if (!known.has(keyword)) throw new Error(`Unsupported keyword ${keyword}`);
  const type = typeOf(value);
  if (![schema.type].flat().includes(type)) return [`${at} is ${type}`];
  const found: string[] = [];
  if (schema.enum && !schema.enum.includes(value)) found.push(`${at} is not in the enum`);
  if (typeof value === "string") {
    const { length } = [...value];
    if (length < (schema.minLength ?? 0)) found.push(`${at} is too short`);
    if (length > (schema.maxLength ?? Number.POSITIVE_INFINITY)) found.push(`${at} is too long`);
    if (schema.pattern && !new RegExp(schema.pattern, "u").test(value))
      found.push(`${at} does not match`);
    if (schema.format) {
      const format = formats[schema.format];
      if (!format) throw new Error(`Unsupported format ${schema.format}`);
      if (!format.test(value)) found.push(`${at} is not a ${schema.format}`);
    }
  }
  if (typeof value === "number" && value < (schema.minimum ?? Number.NEGATIVE_INFINITY))
    found.push(`${at} is too small`);
  if (type === "object") {
    const object = value as Record<string, unknown>;
    for (const name of schema.required ?? [])
      if (!(name in object)) found.push(`${at}.${name} is missing`);
    for (const [name, field] of Object.entries(object)) {
      const property = schema.properties?.[name];
      if (property) found.push(...violations(property, field, isStrict, `${at}.${name}`));
      else if (isStrict || schema.additionalProperties === false)
        found.push(`${at}.${name} is not in the schema`);
    }
  }
  return found;
}

/** Each operation and status that Swift answered in this test file. */
export const answered = new Set<string>();

/** Throws if openapi.json does not allow this response of the Swift version. */
export async function checkResponse(request: Request, response: Response) {
  // Paths may be escaped, and some of the tests send malformed escapes.
  const { pathname: escaped } = new URL(request.url);
  const pathname = /%(?![0-9a-f]{2})|%[89a-f]/i.test(escaped) ? escaped : decodeURI(escaped);
  const method = request.method === "HEAD" ? "GET" : request.method;
  const operation = operations.find(
    (operation) =>
      operation.method === method &&
      new RegExp(`^${operation.path.replace("{id}", "[^/]+")}$`).test(pathname),
  );
  const { status, headers } = response;
  const fail = (reason: string) => {
    throw new Error(`openapi.json does not allow ${method} ${pathname} ${status}: ${reason}`);
  };
  if (!operation) {
    if (status !== 404 && status !== 413) fail("unknown operation");
    return;
  }
  answered.add(`${method} ${operation.path} ${status}`);
  const expected = operation.responses[status];
  if (!expected) return fail("unknown status");
  for (const [name, { required, schema }] of Object.entries(expected.headers ?? {})) {
    const value = headers.get(name);
    const parsed = value !== null && /^\d+$/.test(value) ? Number(value) : value;
    if (value === null ? required : violations(schema, parsed).length > 0)
      fail(`${name}: ${value}`);
  }
  const text = await response.clone().text();
  const [content] = Object.entries(expected.content ?? {});
  if (!content) {
    if (text !== "" || headers.has("Content-Type")) fail("unexpected body");
    return;
  }
  const [type, { schema }] = content;
  if (headers.get("Content-Type") !== type) fail(`Content-Type: ${headers.get("Content-Type")}`);
  if (request.method === "HEAD") return;
  const body = JSON.parse(text);
  const found = violations(schema, body, true);
  if (type === "application/problem+json" && body.status !== status) found.push("another status");
  if (found.length > 0) fail(found.join(", "));
}
