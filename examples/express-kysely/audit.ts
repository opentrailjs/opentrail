// lib/audit.ts in an app: the opentrail() instance, which `opentrail migrate` finds and loads.
import { defineActions, opentrail } from "opentrail";
import { kyselyAdapter } from "opentrail/kysely";
import { connect, type Provider } from "./db.ts";

export const actions = defineActions({
  "invoice.created": { target: "invoice", message: "{actor} created invoice {target}" },
  "invoice.updated": { target: "invoice", message: "{actor} updated invoice {target}" },
});

export async function createAudit(provider: Provider, sqliteFile: string) {
  const db = await connect(provider, sqliteFile);
  return { db, audit: opentrail({ database: kyselyAdapter(db), actions }) };
}

// The example runs the command line tool once per database and says which through these variables.
const setup = await createAudit(
  (process.env.EXAMPLE_PROVIDER ?? "sqlite") as Provider,
  process.env.EXAMPLE_SQLITE_FILE ?? ":memory:",
);
export const db = setup.db;
export const audit = setup.audit;
