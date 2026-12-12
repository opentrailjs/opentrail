import { createClient } from "@libsql/client";
import { drizzle } from "drizzle-orm/libsql";
import * as schema from "../db/schema.ts";

const client = createClient({ url: process.env.DATABASE_URL ?? "file:local.db" });

/** The plain database, for Better Auth and reads. */
export const rawDb = drizzle({ client, schema });
