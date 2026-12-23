import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";

/** Folders the config is looked for in, in order, as Better Auth looks for `auth.ts`. */
const FOLDERS = ["", "lib/server/", "server/audit/", "server/", "audit/", "lib/", "utils/"];
const ROOTS = ["", "src/", "app/"];
const NAMES = ["audit", "audit.server", "audit/index"];
const EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];

/** Every place the config is looked for, relative to the project, in order. */
export const CONFIG_PATHS: readonly string[] = ROOTS.flatMap((root) =>
  FOLDERS.flatMap((folder) => NAMES.flatMap((name) => EXTENSIONS.map((ext) => `${root}${folder}${name}${ext}`))),
);

/** The first config found in the project, or `undefined`. */
export function findConfig(cwd: string): string | undefined {
  for (const path of CONFIG_PATHS) {
    const file = join(cwd, path);
    if (existsSync(file)) return file;
  }
  return undefined;
}

export const NOT_FOUND =
  "Couldn't find your audit config: the file that exports your opentrail() instance. " +
  "Put it in lib/audit.ts (or audit.ts, utils/audit.ts, server/audit.ts or lib/server/audit.ts, also under src/ or app/), " +
  "or pass its path with --config.";

/**
 * Loads `.env.local`, then `.env`, from the project, as Better Auth's CLI
 * does, so `OPENTRAIL_SECRET` and the database URL are there without being
 * exported. A variable already set, in the shell or by the first file, is kept.
 */
export function loadEnv(cwd: string): void {
  for (const name of [".env.local", ".env"]) {
    const file = join(cwd, name);
    if (existsSync(file)) process.loadEnvFile(file);
  }
}

/** JSON with comments and trailing commas, as tsconfig.json allows. */
function parseJsonc(text: string): unknown {
  const source = text.replace(/^﻿/, "");
  // Strip comments, outside strings.
  let plain = "";
  for (let i = 0; i < source.length; i++) {
    const c = source[i];
    if (c === '"') {
      const start = i;
      for (i++; i < source.length && source[i] !== '"'; i++) if (source[i] === "\\") i++;
      plain += source.slice(start, i + 1);
    } else if (c === "/" && source[i + 1] === "/") {
      while (i < source.length && source[i] !== "\n") i++;
      plain += "\n";
    } else if (c === "/" && source[i + 1] === "*") {
      i = source.indexOf("*/", i + 2);
      if (i === -1) break;
      i++;
    } else {
      plain += c;
    }
  }
  // Drop commas before a closing bracket, outside strings.
  let json = "";
  for (let i = 0; i < plain.length; i++) {
    const c = plain[i];
    if (c === '"') {
      const start = i;
      for (i++; i < plain.length && plain[i] !== '"'; i++) if (plain[i] === "\\") i++;
      json += plain.slice(start, i + 1);
    } else if (c === "," && /^\s*[}\]]/.test(plain.slice(i + 1))) {
      // skip it
    } else {
      json += c;
    }
  }
  return JSON.parse(json);
}

interface Tsconfig {
  extends?: string | string[];
  compilerOptions?: { baseUrl?: string; paths?: Record<string, string[]> };
  references?: { path: string }[];
}

interface Resolved {
  /** Absolute. */
  baseUrl?: string;
  paths?: Record<string, string[]>;
  /** The folder of the tsconfig that set `paths`, which they are relative to without a baseUrl. */
  pathsDir?: string;
  references: string[];
}

function readTsconfig(file: string): Tsconfig | undefined {
  try {
    return parseJsonc(readFileSync(file, "utf8")) as Tsconfig;
  } catch {
    return undefined;
  }
}

/** The file an `extends` entry names: a path, or a package's tsconfig. */
function extendsFile(entry: string, from: string): string | undefined {
  if (entry.startsWith(".") || isAbsolute(entry)) {
    const file = resolve(from, entry);
    if (existsSync(file)) return file;
    return existsSync(`${file}.json`) ? `${file}.json` : undefined;
  }
  const require = createRequire(join(from, "tsconfig.json"));
  for (const id of [entry, `${entry}.json`, `${entry}/tsconfig.json`]) {
    try {
      return require.resolve(id);
    } catch {}
  }
  return undefined;
}

/** A tsconfig with what it extends, as TypeScript reads `baseUrl` and `paths`. */
function resolveTsconfig(file: string, depth = 0): Resolved {
  const config = readTsconfig(file);
  const result: Resolved = { references: [] };
  if (!config || depth > 10) return result;
  const dir = dirname(file);
  const parents = config.extends === undefined ? [] : [config.extends].flat();
  for (const entry of parents) {
    const parent = typeof entry === "string" ? extendsFile(entry, dir) : undefined;
    if (!parent) continue;
    const { baseUrl, paths, pathsDir } = resolveTsconfig(parent, depth + 1);
    if (baseUrl !== undefined) result.baseUrl = baseUrl;
    if (paths !== undefined) Object.assign(result, { paths, pathsDir });
  }
  const options = config.compilerOptions ?? {};
  if (typeof options.baseUrl === "string") result.baseUrl = resolve(dir, options.baseUrl);
  if (options.paths && typeof options.paths === "object")
    Object.assign(result, { paths: options.paths, pathsDir: dir });
  for (const ref of config.references ?? []) {
    if (typeof ref?.path !== "string") continue;
    const target = resolve(dir, ref.path);
    result.references.push(target.endsWith(".json") ? target : join(target, "tsconfig.json"));
  }
  return result;
}

/**
 * The `paths` of the project's tsconfig.json (or jsconfig.json), with what it
 * extends and the configs it references, as aliases for jiti: `@/*` becomes
 * `@/`, pointing at the folder its first target names.
 */
export function pathAliases(cwd: string): Record<string, string> {
  const aliases: Record<string, string> = {};
  const seen = new Set<string>();
  const visit = (file: string) => {
    if (seen.has(file) || !existsSync(file)) return;
    seen.add(file);
    const { baseUrl, paths, pathsDir, references } = resolveTsconfig(file);
    const base = baseUrl ?? pathsDir ?? dirname(file);
    for (const [key, targets] of Object.entries(paths ?? {})) {
      const target = Array.isArray(targets) ? targets[0] : undefined;
      if (typeof target !== "string") continue;
      const wild = key.endsWith("/*") && target.endsWith("/*");
      if (!wild && (key.includes("*") || target.includes("*"))) continue;
      const from = wild ? key.slice(0, -1) : key;
      const to = wild ? `${resolve(base, target.slice(0, -2))}/` : resolve(base, target);
      // The project's own tsconfig wins over the ones it references.
      if (from.length > 1 && !(from in aliases)) aliases[from] = to;
    }
    for (const ref of references) visit(ref);
  };
  visit(existsSync(join(cwd, "tsconfig.json")) ? join(cwd, "tsconfig.json") : join(cwd, "jsconfig.json"));
  return aliases;
}

/**
 * `server-only` throws outside a React Server Component, and a Next.js app's
 * config often imports it. Its package has an empty module for servers: use that.
 */
function serverOnlyAlias(file: string): Record<string, string> {
  try {
    const empty = join(dirname(createRequire(file).resolve("server-only")), "empty.js");
    return existsSync(empty) ? { "server-only": empty } : {};
  } catch {
    return {};
  }
}

/**
 * Imports a config, TypeScript or JavaScript, with jiti: path aliases from
 * the tsconfig, imports without an extension, and `server-only` all work.
 * Read fresh each time, so a changed file is never served from a cache.
 *
 * Nothing is kept on disk either. jiti's cache is one folder for every tool that uses it, often in the
 * system's temporary files. Better Auth's CLI failed on a file it found there from us, with `@/db` in it
 * where it puts a real path. And this command holds the signing key: it shouldn't run code that anyone
 * else on the machine may have put in a shared folder.
 */
export async function importConfig(file: string, cwd: string): Promise<Record<string, unknown>> {
  const { createJiti } = await import("jiti");
  const jiti = createJiti(pathToFileURL(file).href, {
    alias: { ...pathAliases(cwd), ...serverOnlyAlias(file) },
    fsCache: false,
    moduleCache: false,
  });
  return (await jiti.import(file)) as Record<string, unknown>;
}

/** How a config's path is shown: relative to the project when it is inside it. */
export function shown(file: string, cwd: string): string {
  const path = relative(cwd, file);
  return path && !path.startsWith("..") && !isAbsolute(path) ? path.replace(/\\/g, "/") : file;
}
