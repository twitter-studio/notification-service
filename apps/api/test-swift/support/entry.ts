import swift from "../../src/swift/index";
import { checkResponse } from "./contract";

/** The deployed program, with every response checked against openapi.json (vitest.config.ts). */
export default {
  ...swift,
  async fetch(request, env, context) {
    const response = await swift.fetch(request, env, context);
    await checkResponse(request as unknown as Request, response);
    return response;
  },
} satisfies ExportedHandler<Env>;
