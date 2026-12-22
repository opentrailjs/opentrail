# Contributing to Opentrail

Thank you for helping. This guide covers how the repository is laid out, how to run the tests, and what a pull request needs.

By taking part you agree to the [code of conduct](CODE_OF_CONDUCT.md). To report a vulnerability, follow the [security policy](SECURITY.md) instead of opening an issue.

## Before you start

- **Bugs:** open an issue with a small reproduction, or a pull request with a failing test.
- **Features:** open an issue first, so we can agree on the design before you write the code.
- **Docs and typos:** a pull request is enough.

## Setup

You need Node 22 or later and pnpm (the version is pinned in `package.json`; `corepack enable` installs it).

```sh
git clone https://github.com/opentrailjs/opentrail.git
cd opentrail
pnpm install
pnpm build
```

## Repository layout

| Path                 | What it holds                                              |
| -------------------- | ---------------------------------------------------------- |
| `packages/opentrail` | The library: every entry point, the CLI and the tests      |
| `apps/docs`          | The documentation site, published at https://opentrail.dev |
| `examples/`          | Runnable example apps, checked in CI                       |
| `benchmarks/`        | Write benchmarks and the bundle size budgets               |

The repository is a pnpm and Turborepo monorepo. Only `opentrail` is published; the docs and examples are private workspace packages.

## Commands

```sh
pnpm build                          # build the package (ESM and CJS, with types)
pnpm test                           # run the test suite
pnpm typecheck                      # type-check
pnpm lint                           # lint and check formatting with Biome
pnpm format                         # fix formatting
pnpm check:packages                 # check the published package with publint and arethetypeswrong
pnpm --filter @opentrail/benchmarks size   # check bundle sizes against their budgets
pnpm --filter @opentrail/docs dev   # run the docs site on localhost:3000
```

## Tests

The tests use Vitest. Without any setup they run against memory, SQLite and PGlite. To also run them against Postgres, MySQL, SQL Server, Kafka, RabbitMQ and S3, start the services and point the tests at them:

```sh
docker compose up -d
export OPENTRAIL_PG_URL=postgres://postgres:opentrail@localhost:5432/opentrail
export OPENTRAIL_MYSQL_URL=mysql://root:opentrail@localhost:3306/opentrail
export OPENTRAIL_MSSQL_URL=mssql://sa:Opentrail-Test-1@localhost:1433/opentrail
export OPENTRAIL_KAFKA_BROKERS=localhost:9092
export OPENTRAIL_AMQP_URL=amqp://localhost
export OPENTRAIL_S3_URL=http://localhost:9000
pnpm test
```

Each variable turns on the tests for that service, so set only the ones you need. A database adapter must pass the shared suite in `opentrail/test-utils` on every database it supports.

The examples run in CI too, for instance `pnpm --filter @opentrail/example-drizzle-invoices example`. The Next.js example has browser tests run by Playwright; see [its README](examples/next-drizzle-better-auth/README.md).

## Pull requests

- Keep each pull request to one change. Add or update tests for it, and update the docs in `apps/docs` when behavior changes.
- `pnpm lint`, `pnpm typecheck` and `pnpm test` should pass before you open it. CI runs them on Node 22 and 24, against every database, along with the examples, the browser tests, the package checks and the size budgets.
- Add a changeset for any change users will notice: run `pnpm changeset`, pick the version bump, and describe the change for the changelog.
- Pull requests are squash-merged, so the title becomes the commit message.

### Pull request titles

Titles follow [Conventional Commits](https://www.conventionalcommits.org): a type, an optional scope, and a short summary in the imperative.

```
feat(prisma): record nested writes
fix(kysely): keep the cursor order on SQL Server
docs: explain retention with legal holds
```

| Type       | Use it for                                   |
| ---------- | -------------------------------------------- |
| `feat`     | A new feature                                |
| `fix`      | A bug fix                                    |
| `perf`     | A change that makes something faster         |
| `refactor` | A code change that changes no behavior       |
| `docs`     | Documentation only                           |
| `test`     | Tests only                                   |
| `build`    | The build, the package or dependencies       |
| `ci`       | The CI workflows                             |
| `chore`    | Anything else that doesn't touch the library |

The scope is the area the change is in, usually an entry point: `core`, `drizzle`, `prisma`, `kysely`, `better-auth`, `react`, `explorer`, `client`, `cli`, `delivery`, `sinks`, `docs` and so on.

## Releases

Releases use [Changesets](https://github.com/changesets/changesets). A maintainer runs the Release workflow, which opens a "Version packages" pull request with the version bumps and the changelog; merging it and running the workflow again publishes to npm with provenance.

## License

By contributing, you agree that your contributions are licensed under the [MIT License](LICENSE).
