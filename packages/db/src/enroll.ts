import { and, eq, isNull } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import type { Db } from "./db";
import { isUniqueViolation } from "./errors";
import {
  installationAttestations,
  installations,
  notificationAccounts,
  relayCredentials,
  sessions,
  usedChallenges,
} from "./schema";
import type { BearerTokenHash } from "./types";

/**
 * Return the relay credential ID only on creation. On retries returning an existing installation,
 * the caller decides whether to rotate the credential (AUTH-002).
 */
export type Enrollment =
  | { created: true; accountId: string; installationId: string; relayCredentialId: string }
  | { created: false; accountId: string; installationId: string };

/**
 * Create the notification account, initial installation, and relay credential in one batch (design
 * §3, step 3). The account UUID is independent of X IDs (ADR-0001). Reuse existing records on
 * retries with the same public key. The caller first verifies possession of the key via signature
 * (AUTH-001).
 */
export type ConsumedChallenge = { nonce: string; expiresAt: Date };
export type NewAttestation = Omit<typeof installationAttestations.$inferInsert, "installationId">;
export type NewSession = { tokenHash: BearerTokenHash; expiresAt: Date };

export async function enrollInstallation(
  db: Db,
  input: {
    publicKey: string;
    attestation?: NewAttestation;
    relaySecretHash: BearerTokenHash;
    /** Signed challenge. Record it first in the batch so UNIQUE rejects reuse. */
    challenge: ConsumedChallenge;
    /**
     * Trial enrollment slot. Prevent concurrent creation of a second account for the same trial.
     */
    trialClaim?: ConsumedChallenge;
    /** Session to create in the same batch. */
    session?: NewSession;
  },
  now = new Date(),
): Promise<Enrollment> {
  const accountId = crypto.randomUUID();
  const installationId = crypto.randomUUID();
  const relayCredentialId = crypto.randomUUID();
  try {
    // D1 commits or rolls back the entire batch to prevent partial writes.
    const session =
      input.session === undefined
        ? []
        : [
            db.insert(sessions).values({
              id: crypto.randomUUID(),
              accountId,
              installationId,
              tokenHash: input.session.tokenHash,
              createdAt: now,
              expiresAt: input.session.expiresAt,
            }),
          ];
    // Record the challenge first so UNIQUE rejects a replay before creating anything.
    const statements: BatchItem<"sqlite">[] = [
      db
        .insert(usedChallenges)
        .values({ nonce: input.challenge.nonce, expiresAt: input.challenge.expiresAt }),
      ...(input.trialClaim === undefined
        ? []
        : [db.insert(usedChallenges).values(input.trialClaim)]),
      db.insert(notificationAccounts).values({ id: accountId, createdAt: now }),
      db.insert(installations).values({
        id: installationId,
        accountId,
        publicKey: input.publicKey,
        createdAt: now,
        lastUsedAt: now,
        attestationState: input.attestation === undefined ? "pending" : "verified",
      }),
      ...(input.attestation === undefined
        ? []
        : [db.insert(installationAttestations).values({ ...input.attestation, installationId })]),
      db.insert(relayCredentials).values({
        id: relayCredentialId,
        accountId,
        secretHash: input.relaySecretHash,
        createdAt: now,
      }),
      ...session,
    ];
    await db.batch(statements as [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]]);
    return { accountId, installationId, relayCredentialId, created: true as const };
  } catch (error) {
    if (!isUniqueViolation(error, "installations.public_key")) throw error;
    // Keep the original error for disabled or deleted accounts instead of returning their records.
    const existing = await db
      .select({ accountId: installations.accountId, installationId: installations.id })
      .from(installations)
      .innerJoin(notificationAccounts, eq(installations.accountId, notificationAccounts.id))
      .where(
        and(
          eq(installations.publicKey, input.publicKey),
          isNull(installations.revokedAt),
          eq(notificationAccounts.state, "active"),
        ),
      )
      .limit(1);
    const row = existing[0];
    if (row === undefined) throw error;
    return { ...row, created: false as const };
  }
}
