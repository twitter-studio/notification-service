import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";

// Apply the production migrations to the test D1 database.
await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
