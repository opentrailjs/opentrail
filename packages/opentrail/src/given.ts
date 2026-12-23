import { OpentrailError } from "./errors";

/** The error for an option that was passed without a value, as when its environment variable is missing. */
export function notSet(option: string): OpentrailError {
  return new OpentrailError("CONFIG", `${option} isn't set. Is its environment variable missing?`);
}

/**
 * The secrets of a list, without those that aren't set: an old one may be
 * gone from the environment already. The first one makes new signatures, so it must be there.
 */
export function givenSecrets(list: readonly (string | undefined)[], option: string): string[] {
  if (list.length > 0 && list[0] === undefined) throw notSet(`${option}: the first secret`);
  return list.filter((s) => s !== undefined);
}
