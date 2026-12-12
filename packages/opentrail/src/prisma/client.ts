import type { GenerateProvider } from "./generate";

/**
 * Each app generates its own Prisma client, with its own model types.
 * Opentrail only calls the model methods every client has.
 */
// biome-ignore lint/suspicious/noExplicitAny: Prisma clients are generated per app.
export type AnyPrisma = any;

/** `AuditEvent` -> `auditEvent`, the property on the client. */
export function delegateName(model: string): string {
  return model.charAt(0).toLowerCase() + model.slice(1);
}

/** `invoice` or `Invoice` -> `Invoice`, the name Prisma passes to extensions. */
export function modelName(name: string): string {
  return name.charAt(0).toUpperCase() + name.slice(1);
}

const PROVIDERS: Record<string, GenerateProvider> = {
  postgresql: "pg",
  postgres: "pg",
  mysql: "mysql",
  sqlite: "sqlite",
};

/** The database the client was generated for. Reads an internal field, so it may come back undefined. */
export function readProvider(client: AnyPrisma): GenerateProvider | undefined {
  const active = client?._activeProvider ?? client?._engineConfig?.activeProvider;
  return typeof active === "string" ? PROVIDERS[active] : undefined;
}

/** The schema the client was generated from. Prisma keeps it on an internal field. */
export function readSchema(client: AnyPrisma): string | undefined {
  const schema = client?._engineConfig?.inlineSchema;
  return typeof schema === "string" ? schema : undefined;
}
