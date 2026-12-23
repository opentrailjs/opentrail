#!/usr/bin/env node
import { run } from "./run";

// The reader of a pipe left, as in `opentrail export -o - | head`: it has what it wanted.
process.stdout.on("error", (error: NodeJS.ErrnoException) => {
  if (error.code !== "EPIPE") throw error;
  process.exit(0);
});

const argv = process.argv.slice(2);
const code = await run(argv, {
  cwd: process.cwd(),
  out: (text) =>
    process.stdout.write(text) ? undefined : new Promise<void>((resolve) => process.stdout.once("drain", resolve)),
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
// A command with --config loads the app's opentrail() instance, whose database
// pool would keep the process running. Exit once the output is written.
process.stdout.write("", () => process.exit(code));
