import { OpentrailError } from "./errors";
import type { OpentrailPlugin } from "./plugin";

/** The errors that say a value is missing, and not that it is wrong. */
const unset = new WeakSet<object>();

/** Marks an error as one for a value that isn't set. */
export function asUnset(error: OpentrailError): OpentrailError {
  unset.add(error);
  return error;
}

/** The error for an option that was passed without a value, as when its environment variable is missing. */
export function notSet(option: string): OpentrailError {
  return asUnset(new OpentrailError("CONFIG", `${option} isn't set. Is its environment variable missing?`));
}

/** Refuses the options in `names` that were passed without a value. CI systems give "" for a secret they don't have. */
export function refuseUnset(options: object, names: readonly string[], where: string): void {
  for (const name of names) {
    const value = (options as Record<string, unknown>)[name];
    if (name in options && (value === undefined || value === "")) throw notSet(`${where} ${name}`);
  }
}

/**
 * The secrets of a list, without those that aren't set: an old one may be
 * gone from the environment already. The first one makes new signatures, so it must be there.
 */
export function givenSecrets(list: readonly (string | undefined)[], option: string): string[] {
  if (list.length > 0 && !list[0]) throw notSet(`${option}: the first secret`);
  return list.filter((s) => s !== undefined && s !== "") as string[];
}

const warned = new Set<string>();

/**
 * Runs `make`, which refuses a value that isn't set. `next build` imports the app's routes, often on a machine
 * without its secrets: there it warns and gives `otherwise`. The app itself still refuses to start.
 */
export function unlessBuilding<T>(make: () => T, otherwise: (error: OpentrailError) => T): T {
  try {
    return make();
  } catch (error) {
    const { process } = globalThis as { process?: { env?: Record<string, string | undefined> } };
    if (process?.env?.NEXT_PHASE !== "phase-production-build" || !unset.has(error as object)) throw error;
    const { message } = error as OpentrailError;
    if (!warned.has(message)) {
      warned.add(message);
      console.warn(`${message} The build goes on, but the running app needs it.`);
    }
    return otherwise(error as OpentrailError);
  }
}

/** Makes a sink, or in a build without its secrets one that sends nothing. */
export function sinkUnlessBuilding(id: string, make: () => OpentrailPlugin): OpentrailPlugin {
  return unlessBuilding(make, (error) => ({ id, sink: { send: () => Promise.reject(error) } }));
}
