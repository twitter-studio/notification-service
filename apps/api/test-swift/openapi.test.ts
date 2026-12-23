import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import {
  deleteAccountMessage,
  deviceMessage,
  enrollmentMessage,
  relayCredentialMessage,
  sessionMessage,
} from "../src/security/installation-key";
import { INVITE } from "../test/helpers/api";
import { newDeviceKey } from "../test/helpers/device-key";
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

// The app's client is generated from openapi.json. `support/relay.ts` checks every response of the Swift
// version against it, in all tests.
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
const headersOf = ({ path, security }: Operation, owner: Owner) =>
  security === undefined ? {} : path === "/v1/notifications" ? relayBearer(owner) : bearer(owner);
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

/** One change around each limit in the schema. `violations` tells which results are valid. */
function* changes(input: Schema): Generator<Change> {
  const schema = resolve(input);
  yield ["an unknown field", (body) => ({ ...body, unknown: 1 })];
  for (const [name, reference] of Object.entries(schema.properties ?? {})) {
    const property = resolve(reference);
    yield [`no ${name}`, ({ [name]: _, ...rest }) => rest];
    const values: unknown[] = [null, 1, true, "", "\u0000", "é", [], {}, ...(property.enum ?? [])];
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
          (body) => ({ ...body, [name]: apply((body[name] ?? {}) as Body) }),
        ];
  }
}

/**
 * Fields with rules that openapi.json only describes, such as the format of a key or which fields belong to
 * an event. Everything else that the schema allows must not get 422. Text with a control character is also
 * refused.
 */
const stricterThanSchema: Record<string, string[]> = {
  enroll: ["public_key"],
  putDevice: ["apns_token", "topic"],
  verifyDevice: ["code"],
  relayNotification: [
    "dm dm_preview",
    "dm follower_image",
    "dm follower_name",
    "dm type",
    "follow dm_preview",
    "follow follower_image",
    "follow follower_username",
    "follow type",
    "mention dm_preview",
    "mention follower_image",
    "mention follower_name",
    "mention post_id",
    "mention preview.author_image",
    "mention type",
  ],
};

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
      let [accepted, rejected] = [0, 0];
      const body = (await create())[index] ?? {};
      for (const [label, apply] of changes(schema)) {
        const isValid = violations(schema, apply(body)).length === 0;
        // Keep the account for the next change.
        if (isValid && name === "deleteNotificationAccount") continue;
        const answers = [];
        for (const version of versions) {
          const fresh = isValid ? (await create())[index] : body;
          const { status } = await call(version, operation, { body: apply(fresh ?? {}) });
          answers.push(status);
        }
        const [typescript, swift] = answers;
        if (isValid) accepted++;
        else rejected++;
        if (isValid && swift === 422 && !label.includes("\\u0000"))
          stricter.add(`${body.type ?? ""} ${label.replace(/^no |:.*/g, "")}`.trim());
        // A long App Attest proof can exceed the limit of the whole body first.
        if (!isValid && swift !== 422 && swift !== 413) wrong.push(`${label}: Swift ${swift}`);
        if (swift !== typescript) wrong.push(`${label}: TypeScript ${typescript}, Swift ${swift}`);
      }
      expect(wrong).toEqual([]);
      expect([...stricter].sort()).toEqual(
        (stricterThanSchema[name] ?? []).filter(
          (field) => body.type === undefined || field.startsWith(`${body.type} `),
        ),
      );
      expect(rejected).toBeGreaterThan(5);
      if (name !== "deleteNotificationAccount") expect(accepted).toBeGreaterThan(0);
    },
    20_000,
  );

  it.each(withBody.map((operation) => [operation.operationId, operation] as const))(
    "of %s must be JSON of a limited size",
    async (_, operation) => {
      const headers = headersOf(operation, owner);
      const type = { ...headers, "Content-Type": "text/plain" };
      expect((await call("swift", operation, { headers: type, body: {} })).status).toBe(415);
      const large = { a: "a".repeat(100_000) };
      expect((await call("swift", operation, { headers, body: large })).status).toBe(413);
    },
  );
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
