#!/usr/bin/env node
import { run } from "./run";

const argv = process.argv.slice(2);
const code = await run(argv, {
  cwd: process.cwd(),
  out: (text) => process.stdout.write(text),
  err: (text) => process.stderr.write(text),
  // Only ask when someone can answer: in CI and scripts, --yes is needed.
  confirm: process.stdin.isTTY
    ? async (question) => {
        const { createInterface } = await import("node:readline/promises");
        const rl = createInterface({ input: process.stdin, output: process.stdout });
        try {
          return /^y(es)?$/i.test((await rl.question(`${question} (y/N) `)).trim());
        } finally {
          rl.close();
        }
      }
    : undefined,
});
process.exitCode = code;
// checkpoint and verify load the app's opentrail() instance, whose database
// pool would keep the process running. Exit once the output is written.
if (["checkpoint", "verify", "prune", "export", "migrate"].some((c) => argv.includes(c)))
  process.stdout.write("", () => process.exit(code));
