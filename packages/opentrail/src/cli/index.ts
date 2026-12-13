#!/usr/bin/env node
import { run } from "./run";

const argv = process.argv.slice(2);
const code = await run(argv, {
  cwd: process.cwd(),
  out: (text) => process.stdout.write(text),
  err: (text) => process.stderr.write(text),
});
process.exitCode = code;
// checkpoint and verify load the app's opentrail() instance, whose database
// pool would keep the process running. Exit once the output is written.
if (argv.includes("checkpoint") || argv.includes("verify")) process.stdout.write("", () => process.exit(code));
