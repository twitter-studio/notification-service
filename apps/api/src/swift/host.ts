import { env } from "cloudflare:workers";
import { ConsoleStdout, File, OpenFile, WASI } from "@bjorn3/browser_wasi_shim";

export type Handlers = {
  fetch(request: Request, env: Env, context: ExecutionContext): Promise<Response>;
  queue(batch: MessageBatch, env: Env, context: ExecutionContext): Promise<void>;
  scheduled(controller: ScheduledController, env: Env, context: ExecutionContext): Promise<void>;
};
type Instantiate = (options: { module: WebAssembly.Module; wasi: unknown }) => Promise<unknown>;

declare global {
  var __swiftRuntime: { version: number };
  var __swiftWorker: Handlers;
}

/**
 * Swift seeds its hash tables while it starts, when Workers forbids random values. A constant seed
 * would be public, and senders could craft colliding keys. They do not know the secrets. Tokens,
 * keys, and nonces never come from this seed.
 */
async function startupSeed(): Promise<Uint8Array> {
  const values = Object.values(env).filter((value) => typeof value === "string");
  const text = JSON.stringify(["swift-startup-seed", ...values]);
  return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
}

/** Starts the Swift program. One instance serves the whole isolate. Call it while the script loads. */
export async function startSwift(
  module: WebAssembly.Module,
  instantiate: Instantiate,
): Promise<Handlers> {
  const wasi = new WASI(
    [],
    [],
    [
      new OpenFile(new File([])),
      ConsoleStdout.lineBuffered((line) => console.log(line)),
      ConsoleStdout.lineBuffered((line) => console.error(line)),
    ],
  );
  const host = Object.assign(wasi, {
    setInstance(instance: { exports: { memory: WebAssembly.Memory } }) {
      wasi.inst = instance;
    },
  });
  let seed: Uint8Array | undefined = await startupSeed();
  const random = wasi.wasiImport.random_get as (pointer: number, length: number) => number;
  wasi.wasiImport.random_get = (pointer: number, length: number) => {
    if (!seed) return random(pointer, length);
    if (length > seed.length) throw new Error("Swift needs more startup randomness than expected");
    new Uint8Array(wasi.inst.exports.memory.buffer).set(seed.subarray(0, length), pointer);
    seed = seed.subarray(length);
    return 0;
  };
  // The version of `worker.js` in swift-cloudflare-workers that this file replaces. Swift does not start
  // with another one. Compare the two files before you change it. Unlike `worker.js`, this file does not
  // end the isolate after a trap.
  globalThis.__swiftRuntime = { version: 1 };
  await instantiate({ module, wasi: host });
  seed = undefined;
  return globalThis.__swiftWorker;
}
