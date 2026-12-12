import { OpentrailError } from "./errors";

export interface ActionDefinition {
  /** The target type this action must be logged with, e.g. `"invoice"`. */
  target?: string;
  /** Feed wording, e.g. `"{actor} updated invoice {target}"`. */
  message?: string;
}

export type ActionMap = Record<string, ActionDefinition>;

/** `resource.verb`: lower case words joined by dots, at least one dot. */
export const ACTION_PATTERN = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/;

export function isValidActionName(name: string): boolean {
  return ACTION_PATTERN.test(name);
}

/**
 * Declare the app's actions for type checking and feed wording.
 *
 * ```ts
 * const actions = defineActions({
 *   "invoice.updated": { target: "invoice", message: "{actor} updated invoice {target}" },
 * });
 * ```
 */
export function defineActions<const T extends ActionMap>(actions: T): T {
  for (const name of Object.keys(actions)) {
    if (!isValidActionName(name)) {
      throw new OpentrailError(
        "VALIDATION",
        `Invalid action name "${name}". Use resource.verb in lower case, e.g. "invoice.updated".`,
      );
    }
  }
  return actions;
}
