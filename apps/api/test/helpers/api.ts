import { exports } from "cloudflare:workers";
import { expect } from "vitest";
import type { ChallengePurpose } from "../../src/security/challenge";
import { deleteAccountMessage, enrollmentMessage } from "../../src/security/installation-key";
import { newDeviceKey } from "./device-key";
import { jsonHeaders } from "./http";

/** Test invite code matching vitest.config.ts. */
export const INVITE = "test-invite-code-0123456789";

export type DeviceKey = Awaited<ReturnType<typeof newDeviceKey>>;

export type Enrolled = {
  account_id: string;
  installation_id: string;
  session: { token: string; expires_at: string };
  relay_secret?: string;
  relay_credential_id?: string;
};

/** Call the API with an optional `token` in the `Authorization: Bearer` header. */
export async function call(
  method: string,
  path: string,
  options: { body?: unknown; token?: string; headers?: Record<string, string> } = {},
) {
  const headers = { ...jsonHeaders(), ...options.headers };
  if (options.token !== undefined) headers.Authorization = `Bearer ${options.token}`;
  return exports.default.fetch(`https://notification.test${path}`, {
    method,
    headers,
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  });
}

export async function issueTestChallenge(purpose: ChallengePurpose) {
  const response = await call("POST", "/v1/enrollments/challenge", { body: { purpose } });
  expect(response.status).toBe(200);
  return (await response.json<{ challenge: string }>()).challenge;
}

/** Enroll with a fresh device key. */
export async function enrollNewDevice(): Promise<{ device: DeviceKey; enrolled: Enrolled }> {
  const device = await newDeviceKey();
  const challenge = await issueTestChallenge("enroll");
  const response = await call("POST", "/v1/enrollments", {
    body: {
      challenge,
      public_key: device.publicKey,
      signature: await device.sign(enrollmentMessage(challenge, device.publicKey)),
      invite_code: INVITE,
    },
  });
  expect(response.status).toBe(201);
  return { device, enrolled: await response.json<Enrolled>() };
}

/** Deletes the account through the relay. */
export async function deleteAccount(device: DeviceKey, enrolled: Enrolled) {
  const challenge = await issueTestChallenge("delete_account");
  const signature = await device.sign(deleteAccountMessage(challenge, enrolled.installation_id));
  const response = await call("DELETE", "/v1/account", {
    token: enrolled.session.token,
    body: { challenge, signature },
  });
  expect(response.status).toBe(204);
}

export async function expectProblem(response: Response, status: number) {
  expect(response.status).toBe(status);
  expect(response.headers.get("Content-Type")).toBe("application/problem+json");
  return response.json<{ title: string; detail?: string }>();
}
