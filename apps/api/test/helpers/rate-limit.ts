import { expect } from "vitest";

/**
 * Repeat `attempt` until rate limited. Check both that the limit was reached and how many requests
 * passed.
 *
 * Miniflare resets the rate limit on wall-clock 60-second boundaries, so the sixth request may
 * still succeed. This test runs in under a minute and can cross at most one boundary. Expect
 * between one and two full quotas of successful requests.
 */
export async function expectLimitReached(
  limit: number,
  attempt: () => Promise<"passed" | "limited">,
): Promise<void> {
  const outcomes: string[] = [];
  for (let index = 0; index < limit * 2 + 1; index++) {
    const outcome = await attempt();
    outcomes.push(outcome);
    if (outcome === "limited") break;
  }
  expect(outcomes.at(-1), outcomes.join(",")).toBe("limited");
  expect(outcomes.length - 1, outcomes.join(",")).toBeGreaterThanOrEqual(limit);
}

/**
 * Convert a response status into an `expectLimitReached` result. Fail on any status other than
 * success or 429.
 */
export function outcomeOf(status: number, passed: number): "passed" | "limited" {
  if (status === 429) return "limited";
  expect(status).toBe(passed);
  return "passed";
}
