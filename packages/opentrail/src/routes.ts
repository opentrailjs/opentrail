import { OpentrailError } from "./errors";
import type { OpentrailPlugin } from "./plugin";

/**
 * The handler's own routes, by the endpoint name `authorize` gets for them.
 * A plugin endpoint may not overlap any of them, whatever its method: the
 * handler answers these paths first.
 */
export const BUILT_IN_ROUTES: Readonly<Record<string, string>> = {
  feed: "/feed",
  export: "/export",
  actions: "/actions",
  event: "/events/:id",
};

/** A route's segments, without the slashes at its ends. */
function segments(path: string): string[] {
  return path.replace(/^\/+|\/+$/g, "").split("/");
}

/** Whether one request path could match both routes. */
function overlaps(a: string, b: string): boolean {
  const x = segments(a);
  const y = segments(b);
  return (
    x.length === y.length &&
    x.every((s, i) => {
      const t = y[i] as string;
      return s === t || s.startsWith(":") || t.startsWith(":");
    })
  );
}

/**
 * Checks the plugins' endpoints when the instance is made. An endpoint that
 * would never answer, because a built-in route or an earlier endpoint with the
 * same method takes its paths first, is refused. So is one with the name of a
 * built-in route or of another endpoint: `authorize` tells them apart by name.
 */
export function checkEndpoints(plugins: readonly OpentrailPlugin[]): void {
  const seen: { owner: string; name: string; method: string; path: string }[] = [];
  for (const p of plugins) {
    for (const [name, endpoint] of Object.entries(p.endpoints ?? {})) {
      const owner = `Plugin "${p.id}", endpoint "${name}"`;
      const refuse = (why: string) => new OpentrailError("CONFIG", `${owner}: ${why}`);
      const method = endpoint.method ?? "GET";
      const path = endpoint.path;
      if (typeof path !== "string" || !path.startsWith("/"))
        throw refuse(`its path must start with "/", such as "/stats".`);
      if (segments(path).some((s) => s === "" || s === ":")) throw refuse(`its path "${path}" has an empty segment.`);
      if (Object.hasOwn(BUILT_IN_ROUTES, name)) {
        throw refuse(
          `"${name}" is the name authorize gets for the built-in ${name} route. Name the endpoint something else.`,
        );
      }
      for (const builtIn of Object.values(BUILT_IN_ROUTES)) {
        if (overlaps(path, builtIn)) {
          throw refuse(`${path} overlaps the built-in route ${builtIn}, which would always answer first.`);
        }
      }
      for (const other of seen) {
        if (other.name === name) {
          throw refuse(`${other.owner} has the same name, and authorize gets only the name to tell them apart.`);
        }
        if (other.method === method && overlaps(other.path, path)) {
          throw refuse(
            `${method} ${path} overlaps ${other.owner} (${method} ${other.path}), which would always answer first.`,
          );
        }
      }
      seen.push({ owner, name, method, path });
    }
  }
}
