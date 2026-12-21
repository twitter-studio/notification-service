import { defineConfig } from "drizzle-kit";

// Generate migrations from schema.ts with drizzle-kit and apply them with wrangler d1 migrations
// to avoid drift between handwritten SQL and the schema.
export default defineConfig({
  dialect: "sqlite",
  schema: "./src/schema.ts",
  out: "./migrations",
});
