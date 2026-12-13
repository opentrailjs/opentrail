import { OpentrailError } from "./errors";
import type { Duration } from "./plugin";

const UNITS: Record<string, number> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };

/** Turns `5000`, `"5s"` or `"1m"` into milliseconds. */
export function parseDuration(value: Duration, name: string): number {
  if (typeof value === "number") {
    if (Number.isFinite(value) && value >= 0) return value;
  } else {
    const match = /^(\d+(?:\.\d+)?)(ms|s|m|h|d)$/.exec(String(value).trim());
    if (match) return Number(match[1]) * (UNITS[match[2] as string] as number);
  }
  throw new OpentrailError("CONFIG", `${name} must be milliseconds or text such as "5s", "1m" or "1h".`);
}
