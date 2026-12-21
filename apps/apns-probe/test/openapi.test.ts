import { expect, it } from "vitest";
import { openApiDocument } from "../src/app";

it("matches the generated contract for the authenticated probe-only API", async () => {
  await expect(`${JSON.stringify(openApiDocument(), null, 2)}\n`).toMatchFileSnapshot(
    "../openapi.json",
  );
});
