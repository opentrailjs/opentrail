// The tests pass the secret themselves. One in the shell would turn on features they test
// without it, and an empty one would stop the CLI reading the secret from a project's .env.
delete process.env.OPENTRAIL_SECRET;
