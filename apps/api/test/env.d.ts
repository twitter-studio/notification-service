import type { D1Migration } from "cloudflare:test";

declare global {
  namespace Cloudflare {
    interface Env {
      /** Test-only migrations supplied by vitest.config.ts. */
      TEST_MIGRATIONS: D1Migration[];
      QA_MIGRATIONS: D1Migration[];
      QA_DB: D1Database;
      /** Separate D1 database for testing migrations with existing data (vitest.config.ts). */
      MIGRATION_DB: D1Database;
    }
  }
}
