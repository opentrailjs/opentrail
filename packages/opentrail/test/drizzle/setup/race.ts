// biome-ignore lint/suspicious/noExplicitAny: test helpers work across Drizzle drivers.
type Any = any;

const PG_URL = process.env.OPENTRAIL_PG_URL;
const MYSQL_URL = process.env.OPENTRAIL_MYSQL_URL;

export interface Race {
  /** Whether the other write had to wait, 400ms after it started. */
  blocked?: boolean;
  /** The other write: "done", or the error it failed with. */
  other?: Promise<unknown>;
}

export interface RacingDb {
  db: Any;
  /** Right after this pool next reads `table`, another connection runs `write`. */
  arm(table: string, write: () => Promise<unknown>): Race;
  close(): Promise<void>;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * A Drizzle db on a pool of its own, whose reads can be interleaved with a
 * write from another connection: for node-postgres and mysql2, the drivers
 * whose pools can be wrapped. Undefined for the other test databases.
 */
export async function racingDb(name: string): Promise<RacingDb | undefined> {
  let armed: { pattern: RegExp; write: () => Promise<unknown>; race: Race } | undefined;
  const after = async (statement: unknown) => {
    if (!armed) return;
    const text =
      typeof statement === "string" ? statement : ((statement as Any)?.text ?? (statement as Any)?.sql ?? "");
    if (!armed.pattern.test(text)) return;
    const { write, race } = armed;
    armed = undefined;
    race.other = write().then(
      () => "done",
      (error: unknown) => error,
    );
    race.blocked = (await Promise.race([race.other, sleep(400).then(() => "waiting")])) === "waiting";
  };
  /** Runs the query, then lets the armed write in. */
  const watch = (target: Any, method: string) => {
    const fn = target[method];
    return async (...args: unknown[]) => {
      const result = await fn.apply(target, args);
      await after(args[0]);
      return result;
    };
  };
  const wrap = (target: Any, methods: string[], extra: Record<string, (t: Any) => unknown> = {}): Any =>
    new Proxy(target, {
      get(t, prop) {
        if (typeof prop === "string" && methods.includes(prop)) return watch(t, prop);
        if (typeof prop === "string" && prop in extra) return (extra[prop] as (t: Any) => unknown)(t);
        const value = Reflect.get(t, prop, t);
        return typeof value === "function" ? value.bind(t) : value;
      },
    });
  const arm = (table: string, write: () => Promise<unknown>): Race => {
    const race: Race = {};
    armed = { pattern: new RegExp(`^\\s*select\\b[\\s\\S]*\\bfrom\\s+[\`"]${table}[\`"]`, "i"), write, race };
    return race;
  };

  if (name === "Postgres (node-postgres)" && PG_URL) {
    const { Pool } = await import("pg");
    const { drizzle } = await import("drizzle-orm/node-postgres");
    const pool = new Pool({ connectionString: PG_URL, max: 4 });
    // A transaction runs on a client the pool hands out.
    const client = wrap(pool, ["query"], { connect: (t) => async () => wrap(await t.connect(), ["query"]) });
    return { db: drizzle({ client }), arm, close: () => pool.end() };
  }
  if (name === "MySQL (mysql2)" && MYSQL_URL) {
    const mysql = await import("mysql2/promise");
    const { drizzle } = await import("drizzle-orm/mysql2");
    // Local test container only: lets the client fetch the server key for password auth.
    const pool = mysql.createPool({ uri: MYSQL_URL, connectionLimit: 4, allowPublicKeyRetrieval: true });
    const client = wrap(pool, ["query", "execute"], {
      getConnection: (t) => async () => wrap(await t.getConnection(), ["query", "execute"]),
    });
    return { db: drizzle(client, { mode: "default" }), arm, close: () => pool.end() };
  }
  return undefined;
}
