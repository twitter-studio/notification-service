/**
 * Identify D1 uniqueness violations by SQLite's column list (`devices.token_fingerprint, …`).
 * Check only the start of the innermost D1 error. Drizzle wraps messages with query parameters
 * whose values could produce a false match.
 */
export function isUniqueViolation(error: unknown, columns: string): boolean {
  let innermost: unknown = error;
  while (innermost instanceof Error && innermost.cause instanceof Error)
    innermost = innermost.cause;
  if (!(innermost instanceof Error)) return false;
  const message = innermost.message.replace(/^D1_ERROR: /, "");
  const prefix = `UNIQUE constraint failed: ${columns}`;
  return message === prefix || message.startsWith(`${prefix}:`);
}
