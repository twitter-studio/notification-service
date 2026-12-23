import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";

const api = new URL("../../", import.meta.url);
const read = (path) => readFileSync(new URL(path, api), "latin1");

// Other roots need the testing interface of appattest-swift, which only a file with this import can name.
test("only the test program can name other App Attest roots", () => {
  const files = readdirSync(new URL("Sources/", api), { recursive: true }).filter((path) =>
    path.endsWith(".swift"),
  );
  const importing = files.filter((path) => read(`Sources/${path}`).includes("@_spi"));
  assert.deepEqual(importing, ["TestRelay/TestRelay.swift"]);
});

test("the deployed program does not contain the setting that brings other roots", () => {
  const isMentioned = (path) => read(path).includes("APP_ATTEST_ROOTS");
  assert.equal(isMentioned("test-swift/generated/TestRelay.wasm"), true);
  assert.equal(isMentioned("src/swift/generated/NotificationRelay.wasm"), false);
});
