# Invoices with Next.js, Drizzle and Better Auth

A small invoices app that records every change with Opentrail and shows it back:

- **Per-invoice history**: "Abebe changed amount from 100 to 120".
- **Team activity**: everything the team did, newest first.
- **Sign-ups, sign-ins and team changes** from the Better Auth plugin.

Each team sees only its own activity. The feed endpoint answers `403` without a session.

## Run it

From the repository root:

```sh
pnpm install
pnpm build --filter "./packages/*"
cd examples/next-drizzle-better-auth
pnpm dev
```

Open http://localhost:3000, create an account and a team, then make and edit invoices.
The app keeps its data in `local.db` (SQLite). Delete that file to start over.

Set `BETTER_AUTH_SECRET` to a long random string before you run it anywhere but your own machine.

## Where Opentrail is wired in

| File                           | What it does                                                                                                                                                 |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `db/schema.ts`                 | Adds the `audit_event` table with `sqliteAuditTable()`.                                                                                                      |
| `lib/audit.ts`                 | Creates `audit`, names the actions and wraps the database with `withAudit`.                                                                                  |
| `lib/auth.ts`                  | Adds the `opentrailAudit` Better Auth plugin, which records sign-ins and team changes and serves the feed at `/api/auth/audit` to each member's active team. |
| `lib/session.ts`               | Runs each server action inside `audit.withContext` with the signed-in user and team.                                                                         |
| `components/activity-feed.tsx` | The feed component from the Opentrail shadcn/ui registry.                                                                                                    |
| `components/feeds.tsx`         | The invoice history and the team feed.                                                                                                                       |

## Browser tests

```sh
pnpm build
pnpm exec playwright install chromium
pnpm e2e
```

The tests start the app on port 3100 with a fresh database and check the history, the team feed, that another team can't read it and that the feed refuses requests without a session.
