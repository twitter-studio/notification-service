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
 * Records what the TypeScript version did, in `__snapshots__`, and requires the same of the Swift version.
 * `random` names the values that differ between runs.
 */
export function expectSame(
  swift: unknown,
  typescript: unknown,
  random: Record<string, string | undefined> = {},
) {
  expect(named(typescript, random)).toMatchSnapshot();
  expect(swift).toEqual(typescript);
}
