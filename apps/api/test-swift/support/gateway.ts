import { createExecutionContext } from "cloudflare:test";
import { vi } from "vitest";
import { ApnsPushGateway as TypeScriptGateway } from "../../src/apns/gateway";
import swift from "../../src/swift/index";

export * from "../../src/apns/gateway";

type Options = NonNullable<ConstructorParameters<typeof TypeScriptGateway>[1]>;

/**
 * Replaces the gateway in `test/` so that the Swift version consumes the queue (vitest.config.ts).
 * The TypeScript version still sends the first push, so its messages are what Swift reads.
 */
export class ApnsPushGateway extends TypeScriptGateway {
  constructor(
    private readonly bindings: ConstructorParameters<typeof TypeScriptGateway>[0],
    private readonly options: Options = {},
  ) {
    super(bindings, options);
  }

  override async consume(batch: MessageBatch<unknown>): Promise<void> {
    const { send, now, queue } = this.options;
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const request = new Request(input, init);
      const { url, method, headers, redirect } = request;
      if (send === undefined) throw new Error("Unexpected request");
      return send(url, { method, headers, redirect, body: await request.text() });
    });
    const clock = now && vi.spyOn(Date, "now").mockImplementation(now);
    const env = { ...this.bindings, ...(queue && { APNS_RETRIES: queue }) } as unknown as Env;
    try {
      await swift.queue(
        batch,
        { ...env, APP_ATTEST_POLICY: policy } as Env,
        createExecutionContext(),
      );
    } finally {
      fetch.mockRestore();
      clock?.mockRestore();
    }
  }
}

const policy = JSON.stringify({
  mode: "invite_only",
  appId: "TESTTEAM01.com.example",
  environment: "development",
});
