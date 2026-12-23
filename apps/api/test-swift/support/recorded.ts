import { expect } from "vitest";

/** Replaces each random value with its name, so that two runs give the same text. */
export function named<Value>(value: Value, random: Record<string, string | undefined> = {}): Value {
  let text = JSON.stringify(value);
  const entries = Object.entries(random).filter(
    (entry): entry is [string, string] => typeof entry[1] === "string" && entry[1] !== "",
  );
  // A longer value may contain a shorter one.
  for (const [name, found] of entries.toSorted((a, b) => b[1].length - a[1].length))
    text = text.replaceAll(found, `<${name}>`);
  return JSON.parse(text);
}

/**
 * Requires what the TypeScript version of the relay did before it was removed (ADR-0017). The snapshots in
 * `__snapshots__` were written from its answers while both versions ran the same requests. Update one only
 * for a change that is meant, and say so in the change: `vitest -u` would record whatever the relay does now.
 * `random` names the values that differ between runs.
 */
export function expectRecorded(relay: unknown, random: Record<string, string | undefined> = {}) {
  expect(named(relay, random)).toMatchSnapshot();
}
