import assert from "node:assert/strict";
import { test } from "node:test";
import monitors from "../../../ops/notification-monitors.json" with { type: "json" };

test("the production relay has one recovery template for each alert group", () => {
  assert.deepEqual(
    monitors.map(({ name }) => name).sort(),
    ["apns-rate", "critical", "http-rate", "queue-heartbeat-missing"].map(
      (group) => `Tweetbox production ${group}`,
    ),
  );
});

for (const monitor of monitors) {
  test(`${monitor.name} stays disabled and scoped to the production relay`, () => {
    const heartbeat = monitor.name === "Tweetbox production queue-heartbeat-missing";
    const minutes = heartbeat ? 10 : 5;
    assert.equal(monitor.enabled, false);
    assert.equal(monitor.alert_type, "custom_analytics");
    assert.deepEqual(monitor.mechanisms, { email: [{ id: "ALERT_EMAIL" }] });
    assert.equal(monitor.alert_interval, "1h");
    const { selectors, ...filters } = monitor.filters;
    assert.deepEqual(filters, {
      source: ["sql_api"],
      execution_interval: ["5m"],
      alert_trigger_preferences: ["threshold"],
      alert_trigger_preferences_short_window: [`${minutes}m`],
      alert_trigger_preferences_operator: [heartbeat ? "<" : ">="],
      alert_trigger_preferences_value: ["1"],
    });
    assert.equal(selectors.length, 1);
    assert.ok(
      selectors[0].includes(
        `AS value FROM logs.workersLogs WHERE accountTag = 'ACCOUNT_ID' AND scriptName = 'notification-service-production' AND timestamp >= NOW() - INTERVAL '${minutes}' MINUTE AND `,
      ),
    );
  });
}
