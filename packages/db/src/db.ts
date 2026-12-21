import { drizzle } from "drizzle-orm/d1";
import * as schema from "./schema";

export function createDb(d1: Parameters<typeof drizzle>[0]) {
  return drizzle(d1, { schema });
}

/** Drizzle D1 client. Use `$client` to access D1 directly for raw SQL batches. */
export type Db = ReturnType<typeof createDb>;
