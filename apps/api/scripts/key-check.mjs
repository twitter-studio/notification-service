// Generate a key check value (ADR-0005). Read a Base64-encoded 32-byte key from stdin and print
// only its check value. This matches KeyChecks.value in Sources/RelayCore/KeyChecks.swift.
// Never print the key. Pipe it from a password manager using a command like this one.
// op read 'op://…/DEVICE_TOKEN_KEY_k2' | node apps/api/scripts/key-check.mjs
// Keep key files outside the repository to avoid committing them accidentally. We also ignore
// key.txt and *.key.
import { createHash } from "node:crypto";

const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const key = Buffer.from(Buffer.concat(chunks).toString("utf8").trim(), "base64");
if (key.length !== 32) {
  console.error("key must be 32 bytes of Base64");
  process.exit(1);
}
const digest = createHash("sha256").update("twitter-studio/key-check/v1").update(key).digest("hex");
console.log(digest.slice(0, 16));
