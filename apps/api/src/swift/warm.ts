import type { Handlers } from "./host";

/** Replaces Request and Response, whose bodies count as I/O and are forbidden while the script loads. */
class Message {
  readonly url: string;
  readonly method: string;
  readonly status: number;
  readonly headers: Headers;
  readonly body: object | null;
  readonly arrayBuffer: () => Promise<ArrayBuffer>;

  constructor(url: string, content: unknown, options: RequestInit & ResponseInit = {}) {
    const bytes = new Uint8Array(
      typeof content === "string" ? new TextEncoder().encode(content) : ((content ?? []) as []),
    );
    this.url = url;
    this.method = options.method ?? "GET";
    this.status = options.status ?? 200;
    this.headers = new Headers(options.headers);
    const chunks = [bytes];
    const read = async () => {
      const value = chunks.pop();
      return { done: !value, value };
    };
    const cancel = async () => {};
    this.body = bytes.length ? { getReader: () => ({ read, cancel }), cancel } : null;
    this.arrayBuffer = async () => bytes.buffer;
  }
}
class FakeRequest extends Message {
  /** Swift reads it for every request. */
  readonly cf = {
    ...{ colo: "NRT", country: "JP", continent: "AS", timezone: "Asia/Tokyo" },
    ...{ latitude: "35.0", longitude: "139.0", asn: 1, asOrganization: "a" },
    ...{ httpProtocol: "HTTP/3", clientAcceptEncoding: "gzip", tlsVersion: "TLSv1.3" },
  };

  constructor(url: string, options: RequestInit = {}) {
    super(url, options.body, options);
  }
}
class FakeResponse extends Message {
  constructor(content: unknown, options: ResponseInit = {}) {
    super("", content, options);
  }
}

const id = "00000000-0000-4000-8000-000000000001";
const topic = "com.example.warm-up";
const secret = "A".repeat(43);
const encode = (text: string) => new TextEncoder().encode(text);
const base64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const base64URL = (bytes: Uint8Array) =>
  base64(bytes).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");

/** The number 1 as a P-256 key in PKCS #8. Anyone can use it, and APNs knows no such key. */
function publiclyKnownSigningKey(): Uint8Array<ArrayBuffer> {
  const prefix = "3041020100301306072a8648ce3d020106082a8648ce3d030107042730250201010420";
  const bytes = Uint8Array.from(prefix.match(/../g) ?? [], (byte) => Number.parseInt(byte, 16));
  return new Uint8Array([...bytes, ...new Uint8Array(31), 1]);
}
/** Its public key, the generator point of P-256. */
const publicKey =
  "BGsX0fLhLEJH-Lzm5WOkQPJ3A32BLeszoPShOUXYmMKWT-NC4v4af5uO5-tKfA-eFivOM1drMV7Oy7ZAaDe_UfU";
const appId = `AAAAAAAAAA.${topic}`;
const sha256 = async (text: string) =>
  new Uint8Array(await crypto.subtle.digest("SHA-256", encode(text)));

/**
 * A session renewal whose App Attest signature is wrong. Verification runs to its end, and the request stops
 * before it needs a random session token.
 */
async function renewal(challengeKey: Uint8Array<ArrayBuffer>, now: number): Promise<object> {
  const hmac = { name: "HMAC", hash: "SHA-256" };
  const payload = JSON.stringify({ v: 1, n: secret, p: "session", e: now + 60_000 });
  const signed = `c1.${base64URL(encode(payload))}`;
  const mac = await crypto.subtle.sign(
    "HMAC",
    await crypto.subtle.importKey("raw", challengeKey, hmac, false, ["sign"]),
    encode(signed),
  );
  const challenge = `${signed}.${base64URL(new Uint8Array(mac))}`;
  const ecdsa = { name: "ECDSA", namedCurve: "P-256", hash: "SHA-256" };
  const signature = await crypto.subtle.sign(
    ecdsa,
    await crypto.subtle.importKey("pkcs8", publiclyKnownSigningKey(), ecdsa, false, ["sign"]),
    encode(`twitter-studio/session/v1\n${challenge}\n${id}`),
  );
  const category = "apple_validation_category_01";
  const authenticatorData = [
    ...(await sha256(appId)),
    ...[0, 0, 0, 0, 1],
    // {category: h'04000000'}, the App Store
    ...[0xa1, 0x78, category.length, ...encode(category), 0x44, 4, 0, 0, 0],
  ];
  // {"authenticatorData": …, "signature": …}, with 1 for both numbers of the signature
  const assertion = [
    ...[0xa2, 0x71, ...encode("authenticatorData")],
    ...[0x58, authenticatorData.length, ...authenticatorData],
    ...[0x69, ...encode("signature"), 0x48, 0x30, 6, 2, 1, 1, 2, 1, 1],
  ];
  return {
    installation_id: id,
    challenge,
    signature: base64URL(new Uint8Array(signature)),
    app_attest: { kind: "assertion", key_id: secret, data: base64URL(new Uint8Array(assertion)) },
  };
}

/** Settings with made-up keys, and a device whose token they encrypt. */
async function settings() {
  const [deviceKey, fingerprintKey, challengeKey] = [
    new Uint8Array(32).fill(1),
    new Uint8Array(32).fill(2),
    new Uint8Array(32).fill(3),
  ];
  const check = async (key: Uint8Array) => {
    const text = encode("twitter-studio/key-check/v1");
    const hash = await crypto.subtle.digest("SHA-256", new Uint8Array([...text, ...key]));
    return Array.from(new Uint8Array(hash, 0, 8), (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join("");
  };
  const token = encode("ab".repeat(32));
  const nonce = new Uint8Array(12);
  const additionalData = encode(
    JSON.stringify(["twitter-studio/apns-device-token", "v1", "k", id, "production", topic]),
  );
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: nonce, additionalData },
    await crypto.subtle.importKey("raw", deviceKey, "AES-GCM", false, ["encrypt"]),
    token,
  );
  const hmac = { name: "HMAC", hash: "SHA-256" };
  const mac = await crypto.subtle.sign(
    "HMAC",
    await crypto.subtle.importKey("raw", fingerprintKey, hmac, false, ["sign"]),
    token,
  );
  const signingKey = base64(publiclyKnownSigningKey());
  return {
    challengeKey,
    device: {
      id,
      installation_id: id,
      apns_token_ciphertext: `v1.k.${base64URL(nonce)}.${base64URL(new Uint8Array(ciphertext))}`,
      token_fingerprint: `f1.${base64URL(new Uint8Array(mac))}`,
      apns_environment: "production",
    },
    bindings: {
      APNS_TOPICS: topic,
      APP_ATTEST_POLICY: JSON.stringify({
        mode: "required",
        appId,
        environment: "production",
      }),
      PUBLIC_DELIVERY_ENABLED: "true",
      DEVICE_TOKEN_KEYS: JSON.stringify({ current: "k", keys: { k: base64(deviceKey) } }),
      DEVICE_TOKEN_FINGERPRINT_KEY: base64(fingerprintKey),
      CHALLENGE_SIGNING_KEY: base64(challengeKey),
      DEVICE_TOKEN_KEY_CHECKS: JSON.stringify({
        fingerprint: await check(fingerprintKey),
        keys: { k: await check(deviceKey) },
      }),
      APNS_PROVIDER_KEYS: JSON.stringify([
        {
          environment: "production",
          topic,
          key_id: "AAAAAAAAAA",
          team_id: "AAAAAAAAAA",
          private_key: `-----BEGIN PRIVATE KEY-----\n${signingKey}\n-----END PRIVATE KEY-----`,
        },
      ]),
    },
  };
}

/** Answers each query with one row that has what the query asks for. */
function fakeDatabase(device: object, steps: string[]) {
  const credential = { id, account_id: id };
  const installation = {
    account_id: id,
    public_key: publicKey,
    attestation_state: "verified",
    key_id: secret,
    attested_key: publicKey,
    counter: 0,
    app_id: appId,
    environment: "production",
  };
  const answers: [start: string, row: object | undefined][] = [
    ["SELECT i.account_id, i.public_key", installation],
    ["SELECT c.id", credential],
    ["SELECT s.id", { ...credential, installation_id: id }],
    ["SELECT d.id, d.installation_id", device],
    ["SELECT id, state, verified_at FROM devices", { id, state: "active", verified_at: 1 }],
    ["SELECT state, updated_at FROM delivery_dedup", undefined],
    ["INSERT INTO relay_usage", { count: 1 }],
    ["INSERT INTO delivery_dedup", { lease_id: id }],
    ["UPDATE delivery_dedup", { event_key: "k" }],
    ["UPDATE relay_credentials", undefined],
    ["SELECT count(*)", { count: 0, last: null, ids: "[]" }],
    ["SELECT rowid, id FROM notification_accounts", undefined],
    ["DELETE FROM", undefined],
    ["SELECT id, expires_at FROM relay_credentials", undefined],
  ];
  const run = async (sql: string) => {
    const answer = answers.find(([start]) => sql.trimStart().startsWith(start));
    if (!answer) steps.push(`unknown query ${sql.trimStart().slice(0, 40)}`);
    return { success: true, results: answer?.[1] ? [answer[1]] : [], meta: { changes: 0 } };
  };
  const statement = (sql: string) => {
    const self = { sql, bind: () => self, all: () => run(sql), run: () => run(sql) };
    return self;
  };
  return {
    prepare: statement,
    batch: (statements: { sql: string }[]) => Promise.all(statements.map(({ sql }) => run(sql))),
  };
}

/**
 * Handles made-up events with made-up settings, so that the engine has compiled the common paths before
 * the first real event. Compiling them inside that event takes more CPU time than the Workers Free plan
 * allows.
 *
 * Call it only while the script loads. It replaces globals, and no other event may run meanwhile. Nothing
 * here reaches the network, the database, or the real settings. It leaves `crypto.getRandomValues` alone,
 * so nothing that needs a secret random value can run here. Throws if an event does not take its path.
 */
export async function warmUp(swift: Handlers): Promise<void> {
  const steps: string[] = [];
  const jobs: unknown[] = [];
  const { bindings, device, challengeKey } = await settings();
  const limiter = { limit: async () => ({ success: true }) };
  const env = {
    ...bindings,
    DB: fakeDatabase(device, steps),
    AUTH_RATE_LIMITER: limiter,
    CLIENT_RATE_LIMITER: limiter,
    INSTALLATION_RATE_LIMITER: limiter,
    RELAY_RATE_LIMITER: limiter,
    APNS_RETRIES: {
      send: async (job: unknown) => void jobs.push(job),
      sendBatch: async () => {},
      metrics: async () => {
        steps.push("metrics");
        return { backlogCount: 0, backlogBytes: 0 };
      },
    },
  } as unknown as Env;
  const pending: Promise<unknown>[] = [];
  const context = {
    waitUntil: (promise: Promise<unknown>) => void pending.push(promise),
    passThroughOnException() {},
  } as unknown as ExecutionContext;
  // Date.now() stands still while the script loads and can be 0.
  const occurred_at = new Date(Date.now()).toISOString();
  const notification = () =>
    new FakeRequest("https://warm-up.invalid/v1/notifications", {
      method: "POST",
      body: JSON.stringify({
        event_id: "warm-up",
        type: "mention",
        route_id: id,
        post_id: "1",
        occurred_at,
        preview: { author: "a", excerpt: "warm up", author_name: "名前" },
      }),
      headers: { Authorization: `Bearer tsr_${secret}`, "Content-Type": "application/json" },
    });
  const requests = [
    notification(),
    notification(),
    new FakeRequest("https://warm-up.invalid/v1/settings", {
      headers: { Authorization: `Bearer tss_${secret}` },
    }),
    new FakeRequest("https://warm-up.invalid/v1/sessions", {
      method: "POST",
      body: JSON.stringify(await renewal(challengeKey, Date.now())),
      headers: { "Content-Type": "application/json" },
    }),
    new FakeRequest("https://warm-up.invalid/health"),
  ];
  const statuses = [200, 503, 200];

  const replaced: [target: object, name: string, value: unknown][] = [
    [
      globalThis,
      "fetch",
      async () => {
        const status = statuses.shift() ?? 500;
        steps.push(`APNs ${status}`);
        return new FakeResponse(null, { status });
      },
    ],
    [globalThis, "Request", FakeRequest],
    [globalThis, "Response", FakeResponse],
    [globalThis, "AbortSignal", { timeout: () => ({}), any: () => ({}) }],
    // For request and lease IDs. Swift looks it up on every call.
    [crypto, "randomUUID", () => id],
    [Math, "random", () => 0],
    [console, "log", () => {}],
    [
      console,
      "info",
      ({ event, stage }: { event: string; stage?: string }) => {
        if (event === "app_attest_assertion_rejected") steps.push(`${stage}`);
      },
    ],
    // Swift only logs some failures.
    [console, "error", (message: unknown) => void steps.push(String(message))],
  ];
  const originals = replaced.map(([target, name]) => Object.getOwnPropertyDescriptor(target, name));
  try {
    for (const [target, name, value] of replaced)
      Object.defineProperty(target, name, { value, configurable: true, writable: true });
    for (const request of requests) {
      const response = await swift.fetch(request as unknown as Request, env, context);
      steps.push(`${response.status}`);
    }
    await Promise.all(pending);
    const messages = jobs.map((body) => ({
      id: "1",
      body,
      attempts: 1,
      timestamp: new Date(),
      ack: () => void steps.push("ack"),
      retry: () => void steps.push("retry"),
    }));
    await swift.queue({ queue: "warm-up", messages } as unknown as MessageBatch, env, context);
    const schedule = [
      ["*/5 * * * *", 0],
      ...[17, 27, 37, 47].map((minute) => ["17,27,37,47 18 * * *", minute * 60_000]),
    ];
    for (const [cron, scheduledTime] of schedule)
      await swift.scheduled({ cron, scheduledTime } as ScheduledController, env, context);
  } finally {
    for (const [index, [target, name]] of replaced.entries()) {
      const original = originals[index];
      if (original) Object.defineProperty(target, name, original);
      else Reflect.deleteProperty(target, name);
    }
  }
  const expected = [
    "APNs 200",
    "202",
    "APNs 503",
    "202",
    "200",
    "signature_check",
    "401",
    "200",
    "APNs 200",
    "ack",
    "metrics",
  ];
  if (steps.join() !== expected.join()) throw new Error(`Unexpected steps: ${steps}`);
}
