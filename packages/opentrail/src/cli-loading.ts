/**
 * Set while the CLI loads a config. `opentrail generate` loads the config to write the tables, so an
 * adapter can't refuse to start because they aren't there yet: it checks when it is used instead.
 * A symbol on `globalThis`, so the CLI and the adapter agree whichever build of the package each loaded.
 */
const LOADING = Symbol.for("opentrail.cli-loading");

type Flagged = Record<symbol, unknown>;

/** True while the CLI loads a config. */
export function loadingForCli(): boolean {
  return (globalThis as Flagged)[LOADING] === true;
}

/** Runs `load` with the flag set, and puts it back after. */
export async function whileLoadingForCli<T>(load: () => Promise<T>): Promise<T> {
  const flags = globalThis as Flagged;
  const before = flags[LOADING];
  flags[LOADING] = true;
  try {
    return await load();
  } finally {
    if (before === undefined) delete flags[LOADING];
    else flags[LOADING] = before;
  }
}
