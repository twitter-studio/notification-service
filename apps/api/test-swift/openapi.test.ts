import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { INVITE } from "../test/helpers/api";
import { newDeviceKey } from "../test/helpers/device-key";
import {
  deleteAccountMessage,
  deviceMessage,
  enrollmentMessage,
  relayCredentialMessage,
  sessionMessage,
} from "../test/helpers/installation-key";
import {
  answered,
  checkResponse,
  type Operation,
  operations,
  resolve,
  type Schema,
  violations,
} from "./support/contract";
import { withDevice } from "./support/device";
import {
  bearer,
  challengeFor,
  type Owner,
  observed,
  resetObserved,
  run,
  send,
  type Version,
  versions,
} from "./support/versions";

// The app's client is generated from openapi.json, which is written by hand. `support/relay.ts` and
// `support/entry.ts` check every response of the relay against it, in all tests, and the tests here check
// that the relay accepts and refuses requests as it says.
let owner: Owner;
let code = "";
beforeEach(async () => {
  ({ owner } = await withDevice());
  resetObserved();
  observed.sendCode = async (push) => {
    code = push.code;
    return true;
  };
});

const relayBearer = ({ enrolled }: Owner) => ({ Authorization: `Bearer ${enrolled.relay_secret}` });
const image = "https://pbs.twimg.com/profile_images/1/a.jpg";
const event = (change: object) => ({
  event_id: crypto.randomUUID(),
  route_id: "3b241101-e2bb-4255-8caf-4136c566a962",
  occurred_at: new Date().toISOString(),
  ...change,
});

/** Valid bodies for one use, which together contain every field except the App Attest proof. */
const bodies: Record<string, (owner: Owner) => Promise<object>[]> = {
  issueChallenge: () => [Promise.resolve({ purpose: "enroll" })],
  enroll: () => [
    (async () => {
      const [device, challenge] = [await newDeviceKey(), await challengeFor("enroll")];
      const signature = await device.sign(enrollmentMessage(challenge, device.publicKey));
      return { challenge, public_key: device.publicKey, signature, invite_code: INVITE };
    })(),
  ],
  createSession: ({ device, enrolled: { installation_id } }) => [
    (async () => {
      const challenge = await challengeFor("session");
      const signature = await device.sign(sessionMessage(challenge, installation_id));
      return { installation_id, challenge, signature };
    })(),
  ],
  rotateRelayCredential: ({ device, enrolled }) => [
    (async () => {
      const challenge = await challengeFor("relay_credential");
      const message = relayCredentialMessage(challenge, enrolled.installation_id);
      return { challenge, signature: await device.sign(message) };
    })(),
  ],
  deleteNotificationAccount: ({ device, enrolled }) => [
    (async () => {
      const challenge = await challengeFor("delete_account");
      const message = deleteAccountMessage(challenge, enrolled.installation_id);
      return { challenge, signature: await device.sign(message) };
    })(),
  ],
  putDevice: ({ device, enrolled }) => [
    (async () => {
      const challenge = await challengeFor("device");
      const input = { apnsToken: "ab".repeat(32), topic: env.APNS_TOPICS, enabled: true };
      const signature = await device.sign(
        deviceMessage(challenge, enrolled.installation_id, {
          ...input,
          apnsEnvironment: "sandbox",
        }),
      );
      return {
        apns_token: input.apnsToken,
        apns_environment: "sandbox",
        topic: input.topic,
        enabled: true,
        challenge,
        signature,
      };
    })(),
  ],
  verifyDevice: (owner) => [
    (async () => {
      const id = owner.enrolled.installation_id;
      await run("UPDATE devices SET verified_at = NULL WHERE installation_id = ?1", id);
      const [body] = await Promise.all(bodies.putDevice?.(owner) ?? []);
      await send("swift", "PUT", `/v1/devices/${id}`, { headers: bearer(owner), body });
      return { code };
    })(),
  ],
  relayNotification: () =>
    [
      {
        type: "mention",
        post_id: "1",
        preview: { author: "a", excerpt: "text", author_name: "n", author_image: image },
      },
      { type: "follow", follower_username: "a", follower_name: "n", follower_image: image },
      {
        type: "dm",
        dm_preview: "A".repeat(40),
        event_id: `x2_${crypto.randomUUID().slice(1).padEnd(43, "A")}`,
      },
    ].map(async (change) => event(change)),
};

const idOf = ({ path }: Operation, { enrolled }: Owner) =>
  (path.startsWith("/v1/devices") ? enrolled.installation_id : enrolled.relay_credential_id) ?? "";
const schemes: Record<string, (owner: Owner) => Record<string, string>> = {
  session: bearer,
  relay: relayBearer,
};
const schemeOf = ({ security }: Operation) => Object.keys(security?.[0] ?? {})[0];
const headersOf = (operation: Operation, owner: Owner) =>
  schemes[schemeOf(operation) ?? ""]?.(owner) ?? {};
type Named = Operation & { operationId: string };
const named = operations as Named[];
const withBody = named.filter(({ requestBody }) => requestBody);
const schemaOf = ({ requestBody }: Operation) => {
  const schema = requestBody?.content["application/json"]?.schema;
  if (!schema) throw new Error("no body");
  return schema;
};
const call = (
  version: Version,
  operation: Operation,
  { id = idOf(operation, owner), ...options }: Parameters<typeof send>[3] & { id?: string } = {},
) =>
  send(version, operation.method, operation.path.replace("{id}", id), {
    headers: headersOf(operation, owner),
    bindings: { CLIENT_RATE_LIMITER: { limit: async () => ({ success: true }) } },
    ...options,
  });

it("answers every operation with each documented success", async () => {
  // These end what the others need, in this order.
  const last = [
    "revokeRelayCredential",
    "rotateRelayCredential",
    "disableDevice",
    "deleteNotificationAccount",
  ];
  const order = ({ operationId }: Named) => last.indexOf(operationId);
  answered.clear();
  for (const operation of named.toSorted((a, b) => order(a) - order(b))) {
    const requests = operation.requestBody
      ? (bodies[operation.operationId]?.(owner) ?? [])
      : [Promise.resolve(undefined)];
    expect(requests.length, operation.operationId).toBeGreaterThan(0);
    for (const request of requests) {
      const body = await request;
      if (body) expect(violations(schemaOf(operation), body)).toEqual([]);
      const { status, text } = await call("swift", operation, { body });
      expect(status, `${operation.operationId} ${text}`).toBeLessThan(300);
    }
  }
  // Enrolling the same key again returns the account.
  const enroll = named.find(({ operationId }) => operationId === "enroll");
  if (!enroll) throw new Error("no enroll");
  const device = await newDeviceKey();
  for (const status of [201, 200]) {
    const challenge = await challengeFor("enroll");
    const signature = await device.sign(enrollmentMessage(challenge, device.publicKey));
    const body = { challenge, public_key: device.publicKey, signature, invite_code: INVITE };
    expect((await call("swift", enroll, { body })).status).toBe(status);
  }

  const documented = operations.flatMap(({ method, path, responses }) =>
    Object.keys(responses)
      .filter((status) => status.startsWith("2"))
      .map((status) => `${method} ${path} ${status}`),
  );
  expect([...answered].filter((entry) => / 2\d\d$/.test(entry)).sort()).toEqual(documented.sort());
});

it.each(named.map((operation) => [operation.operationId, operation] as const))(
  "requires credentials for %s as documented",
  async (_, operation) => {
    const body = operation.requestBody ? {} : undefined;
    const { status, headers } = await call("swift", operation, { headers: {}, body });
    expect(status === 401).toBe(operation.security !== undefined);
    expect("www-authenticate" in headers).toBe(operation.security !== undefined);
    for (const [scheme, authorize] of Object.entries(schemes)) {
      if (operation.security === undefined || scheme === schemeOf(operation)) continue;
      const other = await call("swift", operation, { headers: authorize(owner), body });
      expect(other.status, scheme).toBe(401);
    }
  },
);

it.each(
  named
    .filter(({ path }) => path.includes("{id}"))
    .map((value) => [value.operationId, value] as const),
)("rejects an ID that is not a UUID in %s", async (_, operation) => {
  const [body] = (await Promise.all(bodies[operation.operationId]?.(owner) ?? [])) as object[];
  expect((await call("swift", operation, { id: "x", body })).status).toBe(422);
});

type Body = Record<string, unknown>;
type Change = [label: string, apply: (body: Body) => Body];

/** Values on both sides of each rule. A new or changed pattern needs its own. */
const samples: Record<string, string[]> = {
  "^[A-Za-z0-9._:-]{1,128}$": ["a", "._:-Z9", "a".repeat(128), "a".repeat(129), "a/", "a\n"],
  "^[1-9][0-9]{0,18}$": ["1", "9".repeat(19), "9".repeat(20), "0", "01", "1a", "1\n"],
  "^[A-Za-z0-9_]{1,15}$": ["_", "a".repeat(15), "a".repeat(16), "a-", "@a", "a\n"],
  "^[A-Za-z0-9_-]+$": ["-_Az09".repeat(8), `${"A".repeat(40)}=`, `${"A".repeat(40)}+`],
  uuid: ["3b241101-e2bb-4255-8caf-4136c566a962", "3b241101e2bb42558caf4136c566a962", "x"],
  "date-time": [
    new Date().toISOString(),
    new Date().toISOString().replace(/\.\d+/, ""),
    new Date().toISOString().replace("Z", ""),
    new Date().toISOString().slice(0, 16).concat("Z"),
    new Date().toISOString().replace("T", " "),
    "2026-12-23",
  ],
};
const samplesOf = ({ pattern, format }: Schema) =>
  [pattern, format].flatMap((rule) => {
    if (rule === undefined) return [];
    const found = samples[rule];
    if (!found) throw new Error(`No samples for ${rule}`);
    return found;
  });

/** The shortest object that the schema allows, so that a nested change is the only one. */
const smallest = (schema: Schema): Body =>
  Object.fromEntries(
    (schema.required ?? []).map((name) => {
      const property = resolve(schema.properties?.[name] ?? {});
      return [name, property.enum?.[0] ?? "A".repeat(property.minLength ?? 1)];
    }),
  );

/** One change around each limit in the schema. `violations` tells which results are valid. */
function* changes(input: Schema): Generator<Change> {
  const schema = resolve(input);
  yield ["an unknown field", (body) => ({ ...body, unknown: 1 })];
  for (const [name, reference] of Object.entries(schema.properties ?? {})) {
    const property = resolve(reference);
    yield [`no ${name}`, ({ [name]: _, ...rest }) => rest];
    const values: unknown[] = [null, 1, true, "", "\u0000", "é", [], {}, ...(property.enum ?? [])];
    values.push(...samplesOf(property));
    for (const limit of [property.minLength, property.maxLength])
      if (limit !== undefined)
        for (const length of [limit - 1, limit, limit + 1])
          for (const character of ["a", "\u{1F600}"]) values.push(character.repeat(length));
    for (const value of values) {
      const text = JSON.stringify(value);
      const label = `${name}: ${[...text].slice(0, 10).join("")} (${text.length})`;
      yield [label, (body) => ({ ...body, [name]: value })];
    }
    if (property.type === "object")
      for (const [label, apply] of changes(property))
        yield [
          `${name}.${label}`,
          (body) => ({ ...body, [name]: apply((body[name] ?? smallest(property)) as Body) }),
        ];
  }
}

/**
 * Fields with rules that the schemas do not express, such as the format of a key or which fields belong to an
 * event. No other change here may get 422 if the schema allows it. For these fields, a longer `maxLength` in
 * openapi.json would go unnoticed. Not tried here: the relay also refuses outer spaces in display text,
 * UUIDs of an unknown version, and dates that do not exist.
 */
const stricterThanSchema: Record<string, string[]> = {
  enroll: ["public_key"],
  putDevice: ["apns_token", "topic"],
  verifyDevice: ["code"],
  relayNotification: [
    "dm dm_preview",
    "dm event_id",
    "dm follower_image",
    "dm follower_name",
    "dm follower_username",
    "dm post_id",
    "dm preview",
    "dm type",
    "follow dm_preview",
    "follow follower_image",
    "follow follower_username",
    "follow post_id",
    "follow preview",
    "follow type",
    "mention dm_preview",
    "mention follower_image",
    "mention follower_name",
    "mention follower_username",
    "mention post_id",
    "mention preview.author_image",
    "mention type",
  ],
};

/** The changed field after the type of the event. Without the fields inside one that the event lacks. */
function fieldOf(label: string, body: Body) {
  const path = label.replace(/:.*|\bno /g, "");
  const [field = ""] = path.split(".");
  return `${body.type ?? ""} ${field in body ? path : field}`.trim();
}

describe("Request bodies", () => {
  // The events come one by one, because their changes take the longest.
  const cases = withBody.flatMap((operation) =>
    (operation.operationId === "relayNotification" ? [0, 1, 2] : [0]).map(
      (index) => [operation.operationId, index, operation] as const,
    ),
  );
  it.each(cases)(
    "of %s (%i) follow the schema",
    async (name, index, operation) => {
      const schema = schemaOf(operation);
      const create = async () => (await Promise.all(bodies[name]?.(owner) ?? [])) as Body[];
      const wrong: string[] = [];
      const stricter = new Set<string>();
      /** The status of each change, which the TypeScript version gave too. Dates differ between runs. */
      const recorded: [string, number | undefined][] = [];
      let [accepted, rejected] = [0, 0];
      const body = (await create())[index] ?? {};
      for (const [label, apply] of changes(schema)) {
        const isValid = violations(schema, apply(body)).length === 0;

        const answers = [];
        for (const version of versions) {
          // A valid body deletes the account.
          if (name === "deleteNotificationAccount") ({ owner } = await withDevice());
          const fresh = isValid ? (await create())[index] : body;
          const { status } = await call(version, operation, { body: apply(fresh ?? {}) });
          answers.push(status);
        }
        const [swift] = answers;
        recorded.push([label.replace(/"\d{4}-\d\d-\d/, '"<date>'), swift]);
        if (isValid) accepted++;
        else rejected++;
        if (isValid && swift === 422 && !label.includes("\\u0000"))
          stricter.add(fieldOf(label, body));
        // A long App Attest proof can exceed the limit of the whole body first.
        if (!isValid && swift !== 422 && swift !== 413) wrong.push(`${label}: Swift ${swift}`);
        if (isValid && (swift ?? 500) >= 500) wrong.push(`${label}: Swift ${swift}`);
      }
      expect(wrong).toEqual([]);
      expect(recorded).toMatchSnapshot();
      expect([...stricter].sort()).toEqual(
        (stricterThanSchema[name] ?? []).filter(
          (field) => body.type === undefined || field.startsWith(`${body.type} `),
        ),
      );
      expect(rejected).toBeGreaterThan(5);
      expect(accepted).toBeGreaterThan(0);
    },
    20_000,
  );

  it.each(withBody.map((operation) => [operation.operationId, operation] as const))(
    "of %s must be JSON of a limited size",
    async (_, operation) => {
      const headers = headersOf(operation, owner);
      const type = { ...headers, "Content-Type": "text/plain" };
      expect((await call("swift", operation, { headers: type, body: {} })).status).toBe(415);
      expect((await call("swift", operation, { headers })).status).toBe(400);
      const large = { a: "a".repeat(100_000) };
      expect((await call("swift", operation, { headers, body: large })).status).toBe(413);
    },
  );
});

describe("openapi.json", () => {
  it("names the credentials of each operation", () => {
    const security = Object.fromEntries(
      operations.map(({ method, path, security }) => [`${method} ${path}`, security]),
    );
    expect(security).toEqual({
      "GET /health": undefined,
      "POST /v1/enrollments/challenge": undefined,
      "POST /v1/enrollments": undefined,
      "POST /v1/sessions": undefined,
      "POST /v1/relay-credentials/rotate": [{ session: [] }],
      "DELETE /v1/relay-credentials/{id}": [{ session: [] }],
      "GET /v1/settings": [{ session: [] }],
      "DELETE /v1/account": [{ session: [] }],
      "PUT /v1/devices/{id}": [{ session: [] }],
      "DELETE /v1/devices/{id}": [{ session: [] }],
      "POST /v1/devices/{id}/verification": [{ session: [] }],
      "POST /v1/notifications/test": [{ session: [] }],
      "POST /v1/notifications": [{ relay: [] }],
    });
  });

  it("lets only the settings have no device", () => {
    expect(resolve({ $ref: "#/components/schemas/Device" }).type).toBe("object");
    const settings = resolve({ $ref: "#/components/schemas/NotificationSettings" });
    expect(resolve(settings.properties?.device ?? {}).type).toEqual(["object", "null"]);
  });
});

describe("The check itself", () => {
  const request = new Request("https://notification.test/v1/settings");
  const body = { device: null, relay_credential: null };
  const check = (value: unknown, init?: ResponseInit) =>
    checkResponse(request, Response.json(value, init));

  it("accepts a documented response", async () => {
    await check(body);
  });
  it.each<[string, () => Promise<void>]>([
    ["a missing field", () => check({ device: null })],
    ["an unknown field", () => check({ ...body, extra: 1 })],
    ["another type", () => check({ ...body, device: "x" })],
    ["an unknown status", () => check(body, { status: 201 })],
    [
      "a problem with another status",
      () =>
        check(
          { type: "about:blank", title: "t", status: 400, request_id: "r" },
          { status: 401, headers: { "Content-Type": "application/problem+json" } },
        ),
    ],
    ["another content type", () => check(body, { headers: { "Content-Type": "text/plain" } })],
    [
      "a missing header",
      () =>
        check(
          { type: "about:blank", title: "t", status: 429, request_id: "r" },
          { status: 429, headers: { "Content-Type": "application/problem+json" } },
        ),
    ],
    [
      "an unknown operation",
      () => checkResponse(new Request("https://notification.test/v1/x"), new Response()),
    ],
  ])("rejects %s", async (_, act) => {
    await expect(act()).rejects.toThrow("openapi.json does not allow");
  });
});
