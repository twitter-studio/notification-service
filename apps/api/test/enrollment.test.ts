import { env, exports } from "cloudflare:workers";
import {
  createDb,
  deleteAccountFromInstallation,
  findActiveRelayCredential,
  findActiveSession,
  revokeInstallation,
} from "@notification-service/db";
import { describe, expect, it, vi } from "vitest";
import { createApp, MAX_ENROLLMENT_BODY_BYTES } from "../src/app";
import { hashBearerToken } from "../src/security/bearer";
import { issueChallenge, loadChallengeKey } from "../src/security/challenge";
import { fromBase64Url, toBase64Url } from "../src/security/encoding";
import { enrollmentMessage, sessionMessage } from "../src/security/installation-key";
import { consumedChallenge } from "./db/helpers";
import { newDeviceKey } from "./helpers/device-key";
import { clientAddress, jsonHeaders } from "./helpers/http";
import { expectLimitReached, outcomeOf } from "./helpers/rate-limit";

const INVITE = "test-invite-code-0123456789";

async function post(path: string, body: unknown, headers = jsonHeaders()) {
  return exports.default.fetch(`https://notification.test${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

async function challenge(purpose: "enroll" | "session", headers = jsonHeaders()) {
  const response = await post("/v1/enrollments/challenge", { purpose }, headers);
  expect(response.status).toBe(200);
  return (await response.json<{ challenge: string }>()).challenge;
}

async function enroll(
  device: Awaited<ReturnType<typeof newDeviceKey>>,
  overrides: Record<string, string> = {},
) {
  const issued = overrides.challenge ?? (await challenge("enroll"));
  return post("/v1/enrollments", {
    challenge: issued,
    public_key: device.publicKey,
    signature:
      overrides.signature ?? (await device.sign(enrollmentMessage(issued, device.publicKey))),
    invite_code: overrides.invite_code ?? INVITE,
  });
}

type Enrolled = {
  account_id: string;
  installation_id: string;
  session: { token: string; expires_at: string };
  relay_secret?: string;
  relay_credential_id?: string;
};

async function expectProblem(response: Response, status: number) {
  expect(response.status).toBe(status);
  expect(response.headers.get("Content-Type")).toBe("application/problem+json");
  return response.json<{ title: string; detail?: string }>();
}

describe("Device registration", () => {
  it("returns an account, a session, and a relay credential shown once on enrollment with a signed challenge", async () => {
    const device = await newDeviceKey();

    const response = await enroll(device);

    expect(response.status).toBe(201);
    const body = await response.json<Enrolled>();
    expect(body.session.token).toMatch(/^tss_[A-Za-z0-9_-]{43}$/);
    expect(body.relay_secret).toMatch(/^tsr_[A-Za-z0-9_-]{43}$/);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const db = createDb(env.DB);
    expect(
      await findActiveRelayCredential(db, await hashBearerToken(body.relay_secret ?? "")),
    ).toMatchObject({ id: body.relay_credential_id, accountId: body.account_id });
    expect(
      (await findActiveSession(db, await hashBearerToken(body.session.token)))?.installationId,
    ).toBe(body.installation_id);
  });

  it("keeps plaintext session and relay credentials out of the database", async () => {
    const body = await (await enroll(await newDeviceKey())).json<Enrolled>();

    for (const [table, column] of [
      ["sessions", "token_hash"],
      ["relay_credentials", "secret_hash"],
    ] as const) {
      const rows = await env.DB.prepare(`SELECT ${column} AS value FROM ${table}`).all<{
        value: string;
      }>();
      for (const row of rows.results) {
        expect(row.value).not.toBe(body.session.token);
        expect(row.value).not.toBe(body.relay_secret);
      }
    }
  });

  it("prevents reusing a challenge to enroll a different key", async () => {
    const issued = await challenge("enroll");
    expect((await enroll(await newDeviceKey(), { challenge: issued })).status).toBe(201);

    await expectProblem(await enroll(await newDeviceKey(), { challenge: issued }), 409);
  });

  it("rejects a repeated key and challenge with 409", async () => {
    const device = await newDeviceKey();
    const issued = await challenge("enroll");
    const signature = await device.sign(enrollmentMessage(issued, device.publicKey));
    await enroll(device, { challenge: issued, signature });

    await expectProblem(await enroll(device, { challenge: issued, signature }), 409);
  });

  it("returns only a session for the existing account on re-enrollment with the same key and a fresh challenge", async () => {
    const device = await newDeviceKey();
    const first = await (await enroll(device)).json<Enrolled>();

    const retried = await enroll(device);

    expect(retried.status).toBe(200);
    const body = await retried.json<Enrolled>();
    expect(body.account_id).toBe(first.account_id);
    expect(body.relay_secret).toBeUndefined();
    expect(body.session.token).not.toBe(first.session.token);
  });

  it("returns the same 403 for a wrong invite code, closed enrollment, or short invite secret", async () => {
    const wrong = await expectProblem(
      await enroll(await newDeviceKey(), { invite_code: "wrong" }),
      403,
    );

    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    for (const secret of ["", "short-invite-code"]) {
      const device = await newDeviceKey();
      const issued = await challenge("enroll");
      const closed = await createApp().request(
        "https://notification.test/v1/enrollments",
        {
          method: "POST",
          headers: jsonHeaders(),
          body: JSON.stringify({
            challenge: issued,
            public_key: device.publicKey,
            signature: await device.sign(enrollmentMessage(issued, device.publicKey)),
            invite_code: secret,
          }),
        },
        { ...env, ENROLLMENT_INVITE_CODE: secret },
      );
      expect((await expectProblem(closed, 403)).detail, secret).toBe(wrong.detail);
    }
    // Log short secret configuration for the operator without including its value.
    expect(JSON.stringify(log.mock.calls)).toContain("enrollment_invite_code_too_short");
    expect(JSON.stringify(log.mock.calls)).not.toContain("short-invite-code");
    log.mockRestore();
  });

  it("rejects alternate encodings of a public key via unused bits to prevent a duplicate account", async () => {
    const device = await newDeviceKey();
    await enroll(device);
    // A 65-byte value encodes to 87 Base64URL characters. The last character has two unused low
    // bits.
    const last = device.publicKey.at(-1) ?? "A";
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    const variant = `${device.publicKey.slice(0, -1)}${alphabet[alphabet.indexOf(last) ^ 1]}`;
    const issued = await challenge("enroll");

    const response = await post("/v1/enrollments", {
      challenge: issued,
      public_key: variant,
      signature: await device.sign(enrollmentMessage(issued, variant)),
      invite_code: INVITE,
    });

    expect((await expectProblem(response, 422)).detail).toBe("The public key is invalid.");
  });

  it("rejects enrollment with an expired challenge", async () => {
    const key = await loadChallengeKey(env.CHALLENGE_SIGNING_KEY, env.DEVICE_TOKEN_KEY_CHECKS);
    const expired = await issueChallenge(key, "enroll", new Date(Date.now() - 10 * 60 * 1000));

    await expectProblem(await enroll(await newDeviceKey(), { challenge: expired.challenge }), 401);
  });

  it("counts same-key re-enrollment toward the installation's session renewal limit", async () => {
    const device = await newDeviceKey();
    expect((await enroll(device)).status).toBe(201);
    await expectLimitReached(5, async () => outcomeOf((await enroll(device)).status, 200));
  });

  it("preserves the challenge after an invalid signature so a valid signature can authorize enrollment", async () => {
    const device = await newDeviceKey();
    const issued = await challenge("enroll");
    await expectProblem(
      await enroll(device, { challenge: issued, signature: await device.sign("other") }),
      401,
    );

    expect((await enroll(device, { challenge: issued })).status).toBe(201);
  });

  it("returns 401 for off-curve public keys and DER signatures", async () => {
    const offCurve = new Uint8Array(65);
    offCurve[0] = 0x04;
    offCurve.fill(1, 1);
    const issued = await challenge("enroll");
    const fake = toBase64Url(offCurve);
    await expectProblem(
      await post("/v1/enrollments", {
        challenge: issued,
        public_key: fake,
        signature: toBase64Url(new Uint8Array(64).fill(1)),
        invite_code: INVITE,
      }),
      401,
    );

    const device = await newDeviceKey();
    const derIssued = await challenge("enroll");
    const raw = fromBase64Url(await device.sign(enrollmentMessage(derIssued, device.publicKey)));
    await expectProblem(
      await enroll(device, { challenge: derIssued, signature: toBase64Url(toDer(raw)) }),
      401,
    );
  });

  it("accepts one concurrent enrollment per challenge and returns 409 for the rest", async () => {
    const issued = await challenge("enroll");

    const statuses = await Promise.all(
      [await newDeviceKey(), await newDeviceKey()].map(
        async (device) => (await enroll(device, { challenge: issued })).status,
      ),
    );

    expect(statuses.sort()).toEqual([201, 409]);
  });

  it("creates one account for concurrent enrollments with the same key and returns a session for the other request", async () => {
    const device = await newDeviceKey();

    const responses = await Promise.all([enroll(device), enroll(device)]);

    expect(responses.map((response) => response.status).sort()).toEqual([200, 201]);
    const [first, second] = await Promise.all(
      responses.map((response) => response.json<Enrolled>()),
    );
    expect(first?.account_id).toBe(second?.account_id);
  });

  it("rejects re-enrollment for revoked installations or disabled accounts but allows a fresh account after deletion", async () => {
    const db = createDb(env.DB);
    const revoked = await newDeviceKey();
    const revokedBody = await (await enroll(revoked)).json<Enrolled>();
    await revokeInstallation(db, {
      accountId: revokedBody.account_id,
      installationId: revokedBody.installation_id,
    });
    const disabled = await newDeviceKey();
    const disabledBody = await (await enroll(disabled)).json<Enrolled>();
    await env.DB.prepare("UPDATE notification_accounts SET state = 'disabled' WHERE id = ?")
      .bind(disabledBody.account_id)
      .run();
    const deleted = await newDeviceKey();
    const deletedBody = await (await enroll(deleted)).json<Enrolled>();
    await deleteAccountFromInstallation(db, {
      accountId: deletedBody.account_id,
      installationId: deletedBody.installation_id,
      challenge: consumedChallenge(),
    });

    await expectProblem(await enroll(revoked), 403);
    await expectProblem(await enroll(disabled), 403);
    const reenrolled = await enroll(deleted);
    expect(reenrolled.status).toBe(201);
    expect((await reenrolled.json<Enrolled>()).account_id).not.toBe(deletedBody.account_id);
  });

  it("returns 429 and Retry-After for excessive requests from one IP or IPv6 /64", async () => {
    const network = clientAddress().replace(/::1$/, "");
    let attempt = 0;
    await expectLimitReached(20, async () => {
      attempt++;
      // Addresses within the same /64 count toward a shared limit.
      const headers = jsonHeaders(`${network}::${attempt.toString(16)}`);
      const response = await post("/v1/enrollments/challenge", { purpose: "enroll" }, headers);
      if (response.status === 429) {
        expect(response.headers.get("Retry-After")).toBe("60");
        await expectProblem(response, 429);
      }
      return outcomeOf(response.status, 200);
    });
    // Exclude other IPs from this count.
    expect((await post("/v1/enrollments/challenge", { purpose: "enroll" })).status).toBe(200);
  });

  it("returns 401 for signatures using another key, another message, or a session challenge", async () => {
    const device = await newDeviceKey();
    const other = await newDeviceKey();
    const issued = await challenge("enroll");

    await expectProblem(
      await enroll(device, {
        challenge: issued,
        signature: await other.sign(enrollmentMessage(issued, device.publicKey)),
      }),
      401,
    );
    await expectProblem(
      await enroll(device, { signature: await device.sign("something else") }),
      401,
    );
    const sessionChallenge = await challenge("session");
    await expectProblem(
      await enroll(device, {
        challenge: sessionChallenge,
        signature: await device.sign(enrollmentMessage(sessionChallenge, device.publicKey)),
      }),
      401,
    );
  });

  it("returns 422 for malformed public keys or missing input and 413 for oversized bodies", async () => {
    const issued = await challenge("enroll");
    await expectProblem(
      await post("/v1/enrollments", {
        challenge: issued,
        public_key: "AAAA",
        signature: "AAAA",
        invite_code: INVITE,
      }),
      422,
    );
    await expectProblem(await post("/v1/enrollments", { challenge: issued }), 422);
    await expectProblem(await post("/v1/enrollments/challenge", { purpose: "other" }), 422);
    await expectProblem(
      await post("/v1/sessions", {
        installation_id: "not-a-uuid",
        challenge: issued,
        signature: "AAAA",
      }),
      422,
    );
    await expectProblem(
      await post("/v1/enrollments", { padding: "x".repeat(MAX_ENROLLMENT_BODY_BYTES) }),
      413,
    );
  });
});

describe("Session renewal", () => {
  it("issues a new session for a valid installation key signature", async () => {
    const device = await newDeviceKey();
    const enrolled = await (await enroll(device)).json<Enrolled>();
    const issued = await challenge("session");

    const response = await post("/v1/sessions", {
      installation_id: enrolled.installation_id,
      challenge: issued,
      signature: await device.sign(sessionMessage(issued, enrolled.installation_id)),
    });

    expect(response.status).toBe(201);
    const body = await response.json<{ session: { token: string } }>();
    expect(
      (await findActiveSession(createDb(env.DB), await hashBearerToken(body.session.token)))
        ?.accountId,
    ).toBe(enrolled.account_id);
  });

  it("returns the same 401 for the wrong signing key and missing or revoked installations", async () => {
    const device = await newDeviceKey();
    const enrolled = await (await enroll(device)).json<Enrolled>();
    const other = await newDeviceKey();

    const attempt = async (signer: typeof device, installationId: string) => {
      const issued = await challenge("session");
      return post("/v1/sessions", {
        installation_id: installationId,
        challenge: issued,
        signature: await signer.sign(sessionMessage(issued, installationId)),
      });
    };

    const wrongKey = await expectProblem(await attempt(other, enrolled.installation_id), 401);
    const missing = await expectProblem(await attempt(device, crypto.randomUUID()), 401);
    expect(missing.detail).toBe(wrongKey.detail);

    await revokeInstallation(createDb(env.DB), {
      accountId: enrolled.account_id,
      installationId: enrolled.installation_id,
    });
    await expectProblem(await attempt(device, enrolled.installation_id), 401);
  });

  it("returns 429 when one installation renews too many sessions", async () => {
    const device = await newDeviceKey();
    const enrolled = await (await enroll(device)).json<Enrolled>();
    await expectLimitReached(5, async () => {
      const issued = await challenge("session");
      const response = await post("/v1/sessions", {
        installation_id: enrolled.installation_id,
        challenge: issued,
        signature: await device.sign(sessionMessage(issued, enrolled.installation_id)),
      });
      return outcomeOf(response.status, 201);
    });
  });

  it("rejects enrollment challenges and signatures over enrollment messages for session creation", async () => {
    const device = await newDeviceKey();
    const enrolled = await (await enroll(device)).json<Enrolled>();
    const enrollChallenge = await challenge("enroll");
    await expectProblem(
      await post("/v1/sessions", {
        installation_id: enrolled.installation_id,
        challenge: enrollChallenge,
        signature: await device.sign(sessionMessage(enrollChallenge, enrolled.installation_id)),
      }),
      401,
    );

    const issued = await challenge("session");
    await expectProblem(
      await post("/v1/sessions", {
        installation_id: enrolled.installation_id,
        challenge: issued,
        signature: await device.sign(enrollmentMessage(issued, device.publicKey)),
      }),
      401,
    );
  });

  it("prevents using one challenge to create two sessions", async () => {
    const device = await newDeviceKey();
    const enrolled = await (await enroll(device)).json<Enrolled>();
    const issued = await challenge("session");
    const body = {
      installation_id: enrolled.installation_id,
      challenge: issued,
      signature: await device.sign(sessionMessage(issued, enrolled.installation_id)),
    };
    expect((await post("/v1/sessions", body)).status).toBe(201);

    await expectProblem(await post("/v1/sessions", body), 409);
  });
});

/** Convert a 64-byte r‖s signature to DER as produced by SecKeyCreateSignature on iOS. */
function toDer(raw: Uint8Array | undefined): Uint8Array {
  if (raw === undefined) throw new Error("signature is not Base64URL");
  const integer = (bytes: Uint8Array) => {
    let start = 0;
    while (start < bytes.length - 1 && bytes[start] === 0) start++;
    const trimmed = bytes.slice(start);
    const padded = (trimmed[0] ?? 0) >= 0x80 ? [0, ...trimmed] : [...trimmed];
    return [0x02, padded.length, ...padded];
  };
  const body = [...integer(raw.slice(0, 32)), ...integer(raw.slice(32))];
  return new Uint8Array([0x30, body.length, ...body]);
}
