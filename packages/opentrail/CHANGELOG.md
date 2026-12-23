# opentrail

## 0.2.0

### Minor Changes

- 0ece7b8: An insert that `withAudit` or `opentrailExtension` records commits together with its event, as updates and deletes do: Opentrail runs it in a transaction of its own when you don't have one open. So a row can't be there without its event, and a failed event write fails the insert. Before, the row stayed and the event was lost, and with `onError: "throw"` the insert failed while its row was there. `transaction: false` keeps the old way.
- 82cf391: The Better Auth plugin records a password reset with a code by email or phone, and an email changed with a code, from the `emailOTP()` and `phoneNumber()` plugins. Before, only the link did.
- a8a88a5: `betterAuthContext(auth)` works with the Express, Fastify and NestJS helpers. Before, it only knew a `Request` and a Hono context, and an Express app answered every request with a 500.
- 054db12: The Better Auth plugin ties a failed sign-in by username or phone number to the account it was for, and records a wrong code at `/phone-number/verify` as a failed sign-in. Before, the first had the actor `unknown`, and the second wasn't recorded.
- 0be544a: With Better Auth's `organization()` plugin, what people do with their own account, such as signing in, changing their password or turning on two-factor, is recorded in the organization that is active in their session. Before, those events had no organization, so an organization's feed never showed them. Someone who can read an organization's whole feed sees them now.
- 89f8dbf: `withAudit` refuses a table your Drizzle schema doesn't have, when your app starts, and says which name to use: tables go by their name in the database, so `lineItems` is `line_items`. Before, a wrong name recorded nothing and said nothing. A misspelled field in `ignore` is refused too, in `withAudit` and in `opentrailExtension`. Without the schema, a write to a table with a name like the one you listed logs a warning. `ignore` and `id` take a `readonly` list.
- 1b937f6: `verify()` no longer accepts a checkpoint signed with the secret once you set a key pair, so a leaked secret can't be used to change the log and sign it again. If the secret signed checkpoints before you moved to a key pair, set `checkpoints.secretUntil` to the hash of the last one. An instance with only a `publicKey` no longer signs with the secret.
  
  `verify({ expect })` and `opentrail verify --expect <hash>` check that a hash you kept outside the database is still in the chain, which finds checkpoints deleted from the end. `opentrail verify` now exits with 1 when there are no checkpoints.
- 979483d: The CLI refuses an option its command doesn't have. Before, it ignored it, so `opentrail erase user_1 --dry-run --yes` erased the person for good. The error lists the options the command takes.
- 49469e7: The client says so when something else than the audit endpoint answers, such as a login page or a wrong `baseURL`: an `OpentrailClientError` with the code `INVALID_RESPONSE`. Before, `feed()` failed with "Cannot read properties of undefined", and `download()` saved the page as the export. A `NETWORK_ERROR` keeps the reason in `cause`.
- cc2252b: On Drizzle, a write to a captured table inside another query, such as `db.$with("x").as(db.update(...))`, throws, as `db.batch()` does. Before, it ran and nothing was recorded.
- a98d949: The feed stays fast on a big event table. Without a filter, or with only a time range, an outcome or a search, it reads the newest events through the primary key instead of sorting every event. With the Drizzle adapter on Postgres, a page of one organization, person or record uses its index: before, Postgres couldn't, because Drizzle makes it with `NULLS LAST` and the query asked for the other order. No migration is needed.
- 6e0ed4d: **Breaking:** `redact` with `mode: "hash"` needs `OPENTRAIL_SECRET`, as every other feature that uses a key. Without one it stored a plain SHA-256, which gives a salary or a phone number to anyone who tries them all, and an audit log can't be put right afterwards. If you hash without a secret today, print one with `npx opentrail secret`. Hashes of the same value before and after the change don't match.
- a521a24: A legal hold can no longer be ended quietly in the database. `prune()` and `erase()` compare the hold table with the `legal_hold.placed` and `legal_hold.released` events, and stop when a hold was deleted, changed or ended without a release in the log. Those events now also say what the hold covers. `opentrail guard` covers the hold table: a hold can be released, and nothing else. Run it again and add the new file as a migration.
- 6ba7f88: `acceptLate()` now logs an `audit_log.late_accepted` event with who accepted the late event and why, and `verify()` checks those events against the signed revisions. Before, someone with access to the database could delete a late event together with the revision that covered it, and `verify()` passed.
- 77814ac: - `audit.log()`, `audit.query()`, `withContext()` and the framework helpers take ids that are numbers or bigints, such as a serial primary key, with no `String()` around them. They are stored as text, as before. A context with a numeric actor id is now also restored from its header in another process.
  - `withOpentrail` takes a handler whose request is Next's `NextRequest`.
- bb73e21: A slow or hung sink no longer holds up the others. `startDelivery()` waited for every sink before its next run, and nothing limited a `send` of your own, so one receiver that never answered stopped delivery to all of them.
  
  - Each sink now runs at its own pace. `onReport` is called after each run of a sink, so its report holds one sink. `deliver({ sinks })` waits only for the sinks it names.
  - A sink has a `timeout`, 2 minutes by default: a `send` that takes longer counts as failed and is sent again later. `send` also gets a `signal` that aborts then, to pass to `fetch`. The built-in sinks keep the limits they had.
  - A process renews its lease while a send goes on. Before, a send longer than `delivery.lease` was started again by another process, which ran past the lease as well, and the batch never got through.
  - `stop()` ends after the batch in flight, as the docs said. It went on for up to 50 batches.
- 84b9486: `audit.query()` and `audit.export()` throw `INVALID_QUERY` when `organizationId` is passed but `undefined`, `null` or empty. It was read as no filter, so `audit.query({ organizationId: session.activeOrganizationId })` for someone with no active organization gave them every organization's events. To read every organization, leave `organizationId` out.
- b9f328c: Redaction hides more secrets, and fewer values that aren't:
  
  - Hidden by default now: `pass`, `dbPass`, `smtpPass`, `passcode`, `mfaCode`, `verificationCode`, `securityCode`, `signingKey`, `encryptionKey`, `creditCard`, `socialSecurity`, `bankAccountNumber` and `routingNumber`.
  - `true` and `false` are kept under a default key, as in `hasPassword: true`, and so are token counts, as in `maxTokens: 4096`.
  - Your own keys work in any language. A key such as `密码` or `ስልክ` hid every value of every event. A key with no letters or digits now fails at startup.
- cf95d16: Security: someone removed from an organization can no longer read its audit log. Better Auth keeps the organization active in the session of a person another member removes, and three reads trusted the session: `opentrailAudit({ feed: { access: "organization" } })`, `ownActivity(auth, { organization: true })`, and the `authorize` example in the docs. The first two now look the person up among the members on each request, as `{ roles }` and `accessByRole` did already, and `access: "organization"` needs Better Auth's `organization()` plugin. If you copied the example, replace it:
  
  ```ts
  authorize: async (request) => {
    const member = await auth.api.getActiveMember({ headers: request.headers }).catch(() => null);
    return member ? { organizationId: member.organizationId } : false;
  },
  ```
- f04d320: `archiveCheckpoints()` never writes over a copy it made. Each checkpoint goes to `checkpoints/<number>_<hash>.json`, written only when it isn't there yet. Before, a second run put a new version over the old one, also with Object Lock, so a log that was signed again could take the place of the honest copy. Pass a hash from the bucket to `opentrail verify --expect` to check your log against it.
- e8aa1df: `formatEvent` and `describeEvent` are in `opentrail` too, for a Server Component or an email, and with the feed's other helpers in `opentrail/client`, for Vue, Svelte and the rest. Before, they were only in `opentrail/react`, which a Server Component can't call and which needs React.
- 77454fe: Every built-in sink now takes `onRejected`: with `"skip"`, it goes past an event the receiver refuses for good and keeps a dead letter for it. Before, only a sink of your own could, so one refused event held up a webhook, Datadog, Splunk, S3, Kafka or RabbitMQ sink until someone removed it.
- e8a4759: A secret that isn't set is an error instead of a weaker setup. `webhookSink({ secret: process.env.X })` sent its requests without a signature when the variable was missing, and `checkpoints: { privateKey: process.env.X }` signed with the shared secret. Both now throw a `CONFIG` error at startup, as do an S3 access key, a Datadog `apiKey` and a Splunk `token`. To send webhooks without a signature, leave `secret` out. The types of these options take what `process.env` gives, so you can drop the `!`, and `verifyWebhook` does too. In a list of secrets, one after the first may be missing, so you can take an old one out of the environment before you change the code.
- d85fbaa: `verify()` no longer reports every event as changed after you take out a plugin that added a column. New checkpoints list the plugin columns their events have values in, and `verify()` names the one this instance doesn't read. An instance without the `retention` option now says so when events look deleted.

### Patch Changes

- 7bb95d3: `authClient.audit.export()` gives the file as text in both formats, and its type says so. Before, the type said `Response`, CSV came as a string and NDJSON as a `Blob`.
- 1ae4fd2: When `audit.api.feed()` answers 403 because there is no `authorize`, the warning in the server's log says what to call if Better Auth serves the feed: `auth.api.getAuditFeed()`.
- e0b25bf: `ownActivity` and `accessByRole` answer 500 when the session can't be read, such as when the database is down. Before, they answered 403, so an outage looked like a signed-out person.
- bbce555: `next build` works on a machine without your secrets, such as a Docker or CI build. A missing value for a webhook, Datadog, Splunk or S3 sink, for checkpoints or for personal data is a warning in the build's output there. The running app still refuses to start without it. An empty string, which GitHub Actions gives for a secret it doesn't have, now counts as missing everywhere.
- 04c3284: `withAudit` and `opentrailExtension` no longer lock rows more than your own statement does. They read rows with `FOR UPDATE` on Postgres, which also holds back inserts of rows that point at them, so two transactions that each add an order and then update its customer deadlocked, though they don't without Opentrail. The lock is now `FOR NO KEY UPDATE` unless the row is deleted or one of its keys changes. With Drizzle, an insert with `onConflictDoNothing()` locks nothing.
- 30a5093: The `opentrail` command no longer leaves your config in a cache that other tools read. Better Auth's `npx auth generate` failed with "Cannot find module '@/db'" after you changed `lib/audit.ts` and ran an `opentrail` command first.
- e147920: `opentrail export --force` keeps the old file until the new one is complete, so an export that fails midway no longer destroys the last good one. `-o` with the name of a folder says so instead of crashing, and `opentrail export -o - | head` ends without an error.
- 2f66800: - When a server's clock was far ahead and is put right, new events get the right time at once. Until the clock caught up, or the app restarted, they were stamped with the wrong one.
  - A plugin's `before` hook that returns nothing keeps the event. Every event was lost, with a warning that didn't say why.
  - An adapter that is a class with `#private` fields works.
- ef157fb: A page on a trusted origin can read the export's `opentrail-export-count` header, and the headers a plugin endpoint exposes: the CORS headers replaced them. A `trustedOrigins` function is checked as a list is, so one that returns `"*"` no longer lets every site read the feed with the visitor's cookies.
- 808c65a: Someone who downloads the log is recorded as `system` when neither `authorize` nor the request's context says who it is. Your logger now gets a warning that says what to return: `viewer: { id, name }`.
- 1c716d7: Change capture on Drizzle throws when its transaction can't start, as when every connection in the pool is taken. Before, it said that the driver has no transactions, and made the change without locking its rows.
- b6d5af6: `withAudit` tells apart tables with the same name in different database schemas. It looked tables up by name alone, so with `users` listed and a `crm.users` in the app too, a write to one was read from the other: the write failed, or its event had the wrong row. List a table in a schema as `"crm.users"`; the short name still works when no other table has it. The `table` and `cascadeFrom` metadata of its events have the full name.
  
  Updates through a Drizzle `alias()` are recorded too. They weren't, without a warning.
- 96a1c1f: `withAudit` records upserts for what they did in more cases:
  
  - An upsert by a unique column, such as an email on a table whose ids the database makes, is recorded as `created` or `updated` with its row and changes. It was a summary called `created`, also when it updated a row.
  - `onConflictDoNothing()` and MySQL's `ignore()` record only the rows they added. They recorded `created` when they added none.
  - An upsert that updates a row another transaction added a moment earlier is recorded as `updated`, also on Postgres. It was `created`.
- f98a3f0: `opentrail/prisma` exports the `GenerateProvider` type, which `prismaAdapter` and `generatePrismaModel` take.
- 833228b: - `audit_log.exported` records the IP, user agent, request id and trace id your middleware set with `withContext`, and without them reads the IP as `rateLimit.clientIp` says. Behind Cloudflare or two proxies it had the proxy's IP.
  - A download stops reading from the database when the client goes away, as the docs say, and isn't recorded as downloaded.
- 71188d8: The warning for an event that couldn't be stored names the action and says what the database said, on one line. It printed Drizzle's or Prisma's whole error, which quotes the event: names, IP addresses and metadata ended up in the app's log.
- f863e9f: A feed request, export or `query()` with a date past the year 9999 or before the year 1 is answered. On Postgres and MySQL the database refused such a date, and the request ended in a 500.
- 8172f03: `opentrailFastify` sees the user that a route's own `preHandler`, or a `preHandler` hook of the plugin the route is in, sets. Before, only the app's own hooks ran early enough, and events from other routes had the actor `system`.
- 0cbeb11: - When `authorize` limits a reader to one actor, `?actorType=` and `?includeOnBehalfOf=false` narrow what they get. They were ignored, in downloads too.
  - A plugin route's `queryEvents` for an organization or actor outside the reader's scope finds nothing. It gave the events of the scope instead, as if they were what was asked for.
  - `from` and `to` refuse a day that doesn't exist, such as `2026-02-30`, which was read as March 2.
- e7c04eb: Closes three ways around the append-only guard. On Postgres, a role allowed to delete old events could delete new ones by putting its own `clock_timestamp()` in front of Postgres's. On MySQL, an update that changed only the case or the accents of a name went through. On SQLite, `INSERT OR REPLACE` with a stored row's rowid swapped that row for another. Run `opentrail guard` again and add the new file as a migration to get them.
- 8ee79e1: `opentrail guard` says how to add the SQL with the tool your project uses, instead of naming Drizzle and Prisma to everyone.
- b51e78f: A legal hold placed while `prune()` runs keeps the events of the batch in progress. `prune()` read the holds before calling `archive`, which can take minutes, and removed the batch without looking again. It now reads them again right before each delete, and with checkpoints on, signs that the held events stay. If your `archive` names its files after the first event alone, add the time: a batch can come again with some of its events, and must not write over the earlier file.
- 7fd07c3: `audit.erase()` refuses while a legal hold covers an event an agent did on the person's behalf. Before, it only looked at events with the person as the actor or target, so it erased the agent's name from an event under a hold.
- 489a90e: `opentrailHono`: `getActor: (c) => c.get("user")` compiles in TypeScript, as documented. The context type had only `req`, so reading the signed-in user was a type error. Pass `opentrailHono<Context<Env>>` to type `c` with your app's variables.
- fdc51bf: `opentrailHono` records the client's address in an app that has no proxy in front, on Node, Bun and Deno: when no header gives one, it takes the address of the connection. The feed's rate limit counts by it too, where such an app shared one count for everybody.
- 67c5508: An `idempotencyKey` reused for another kind of target or actor with the same id, or for another outcome, throws as other reuse does. The second event was dropped without a word, for example the success after a failed try. `logMany()` with a reused key now stores none of the batch, so running it again doesn't store the others twice.
- deb682f: `opentrail migrate` looks at the tables the app's queries reach. On Postgres and SQL Server, a table of the same name in another schema counted as the app's own, so `migrate` added columns to nothing or did nothing, and the first event failed. It also works on a Kysely db with `CamelCasePlugin`, where it crashed, and says so when the db has `.withSchema()`, where it made the tables in one schema and the events went to another.
- e69b93a: "Load more" works again after the filters change while a page is loading. The button in `ActivityFeed` and `LogExplorer`, and `loadingMore` from `useActivity`, stayed on "loading" until the page was reloaded. A page that was still loading when a refresh started the list again is dropped instead of leaving a gap in the list, and an event that committed late takes its place by time instead of going on top.
- fc6ac51: An MCP tool that is given another function or name with `update()` while the server runs is still logged. Before, its calls left the log without a word.
- d68d245: On MySQL, `withAudit` and `opentrailExtension` no longer make transactions deadlock that upsert different new rows. Opentrail locked the row an upsert might find before looking whether it is there; in MySQL's default REPEATABLE READ that locks the gap around a missing key, and each transaction then waited for the other to insert. It now looks first and locks only rows that are there.
  
  With Drizzle on MySQL, an update that changes nothing in a row another transaction changed first is no longer recorded as a change back to the old values, and an upsert that updates a row another transaction added meanwhile is recorded as an update, not as `created`.
- 8f47c9c: Security: `toNodeHandler` no longer reads a request's body before the handler has decided about the request. It kept the whole body in memory first, so anyone, signed in or not, could send a very large one and use up the server's memory. The body is now read only when a plugin endpoint reads it, up to 1 MB. A larger one gets 413 with the new code `PAYLOAD_TOO_LARGE`. `toNodeHandler(audit, { bodyLimit })` sets another limit.
- 6d8a273: `log()` stores the values of `changes` and `metadata` as they write themselves:
  
  - A Prisma `Decimal` or a `URL` was stored as its internals or as `{}`, and a `bigint` made the call throw. A `Map`, a `Set` and an error are now stored with what they hold.
  - What an object's own `toJSON` returned was not redacted. It is now.
  - An object changed after a `log()` that wasn't awaited could be stored as changed. Now what is stored is what was there at the call.
  - `changes: { status: "paid" }` was stored as an empty change. It now throws, since each field needs `before` and `after`.
- 3d791a1: `opentrailExtension` never leaves out a row it can't read back, such as one behind row-level security or on a replica that lags: a create, update or upsert of a single row then has an event with the row's id and a `reason`, and a warning. There was no event.
  
  On Postgres, an upsert that updates a row another transaction added a moment earlier is recorded as `updated`. It was `created`.
- a1b6777: A relation read straight from a write, `db.member.update({ ... }).team()`, gives the same result under `opentrailExtension` as without it. It gave `{ team: { ... } }` instead of the team, and a create's event could name the related row instead of the new one.
- 3f3e7e7: `opentrailExtension` records fields the app's Prisma client leaves out of every result, with `new PrismaClient({ omit: { user: { passwordHash: true } } })`. Changes to them weren't in the events, and a write that changed nothing else had no event at all. The app's own results still leave them out, and redaction applies to them as to any field.
- a7384f2: When the CLI can't load your config because the Prisma client isn't generated yet, it says to run `npx prisma generate`, and where the client's folder is set.
- 45cc79b: `opentrailExtension` finds rows by an enum whose values have `@map` names. On Postgres, an update, upsert or delete with such an enum in its `where`, or in the model's key, failed with "invalid input value for enum": Opentrail locks the row with SQL of its own, and used the client's name for the value instead of the database's.
- 5b5698f: Change capture on Prisma finds the key of a model with `@@id(name: "...", fields: [...])`. Before, it only read the fields when they came first, so it named rows by a unique field, or not at all.
- 6fd1ef8: - The rate limit with `storage: "database"` stops after 20 tries when it can't read back a count it wrote, as when reads go to a replica that lags, and says what to do. It wrote and read without end, up to 150,000 times for one request.
  - The rate limit in memory no longer looks through every count for each new client once it holds 100,000 of them.
- c749173: Opentrail works with read replicas. With Drizzle's `withReplicas()` or `@prisma/extension-read-replicas`, it reads on the primary, so a replica that lags behind can't hide an event with a repeated `idempotencyKey` or the row a write just made. Writes on Drizzle's `db.$primary` are recorded as well.
- 3d5eff2: `<RelativeTime>` is right on a page the server made a while ago, such as one from a CDN or with ISR. Before, a three-hour-old event could keep saying "just now".
- 86a9d02: `opentrailAudit` records sign-ins with `@better-auth/sso` (OIDC and SAML), with `deviceAuthorization()`, and with any other plugin that starts a session. It knew sign-ins by a list of paths, and those weren't in it, so an organization that signs in through its own identity provider had no `user.signed_in` events. SSO events have the `provider` in their metadata.
- d00dc6e: With `personalData` on, a name someone chose to look like an encrypted value, such as `ote1.AAAAAAAAAAAAAAAAAAAAAA.`, no longer hides itself from the log by reading as erased. It shows as it was written.
- 049f1d4: `opentrailTools` works with a tool whose plain function returns a stream, such as `execute: (input) => report(input)` with an `async function* report`. The model got `{}` instead of the result. It now gets the stream's last value, as from the AI SDK itself.
- 2bf79fd: `opentrailTrpc` keeps the actor and the request's context while a subscription, or a query that streams its answer, runs. Before, events logged there were by `system`.
- ea7478a: An event is stored whatever its text holds. Postgres refuses a NUL character, and half an emoji inside JSON, so an event with one in a title, a name or metadata wasn't logged, and a person could keep what they did out of the log. Both are now stored as `�` (U+FFFD), in filters and in a sink's error too.
- 5b6cc68: `verify()` passes while `prune()` runs on another server. It read the retention records first and the events after, so events removed in between looked deleted by someone, and a scheduled check could raise a false alarm. When a range doesn't match, it now looks for a newer signed record before it reports a problem. Two `prune()` runs at once no longer stop each other the same way.
- a2325ab: Security: `verify()` finds an event that was added with a made-up date. Reads for checkpoints, delivery and retention also compared the event's time, so a row with a new id and an old `occurred_at`, which a role with only `INSERT` can write, was never checked, while the feed showed it at the date it claimed. Those reads now go by id alone, `verify()` reports such a row as the new `misdated` problem, and `checkpoint()` never signs one. Adapters of your own: compare only the id in `readAfter`. The shared test suite checks it.

## 0.1.2

### Patch Changes

- ecb0770: `opentrail generate` works for a Prisma app before its client has the `AuditEvent` model. Loading the config stopped on `prismaAdapter`'s startup check, so the command that writes the model couldn't run, and the error pointed back at it. The adapter now checks when it is used while the CLI loads the config, and still fails at startup in the app. The CLI's next step also says to run `prisma generate`, as Prisma 7's `migrate dev` no longer regenerates the client.

## 0.1.1

### Patch Changes

- 96af41c: `withAudit` records in a Drizzle transaction it wraps. Wrapping a transaction the app opened, `withAudit(tx, audit, options)`, wrote each event on another connection: a rolled-back change kept its event, and on a database with one connection, such as PGlite or SQLite, the write waited on the transaction's lock or was lost. The events now go in that transaction and roll back with it, as they do in `auditedDb.transaction()`.
- a651c44: `withContext` keeps the context for a query the callback returns without awaiting it, such as `() => db.update(...)` with Drizzle or `() => prisma.invoice.update(...)` with Prisma. Those queries run only when awaited, which happened after `withContext` had returned, so their events were recorded without the actor or organization. They are now awaited inside the context, and `withContext` returns a promise of their result.

## 0.1.0

### Minor Changes

- f004c95: First release. Opentrail records who did what, to what, when and from where, keeps it in your own database, and shows it back as an activity feed and a log explorer.
  
  - **Core:** `opentrail()` with typed actions, `log`, `logMany`, `query` with cursor paging and filters (actor, target, action, organization, trace, outcome, text, time and `onBehalfOf`), request context, redaction that always runs, idempotency keys, traces, plugins and the memory adapter. One `secret` or `OPENTRAIL_SECRET` derives a key for every feature, with rotation.
  - **Databases:** Drizzle, Prisma and Kysely adapters for Postgres, MySQL, SQLite and SQL Server, with `opentrail generate` and `opentrail migrate`, table and column renames, and `createAdapter` with a shared test suite for your own adapter. `withAudit` for Drizzle and `opentrailExtension` for Prisma record inserts, updates and deletes with their before and after values.
  - **Reading:** `audit.handler`, which refuses every read until `authorize` allows it, with trusted origins, CORS and rate limiting; `audit.api` for server code; `opentrail/client`, a client typed from your server with client plugins; the React activity feed and the log explorer; and mount helpers for Next.js, Node and Fastify.
  - **Better Auth:** sign-ins, sign-ups, two-factor, password changes, sessions, impersonation, bans and roles, linked accounts, passkeys, API keys, organizations, members and invitations recorded with no other code. The feed can be served as Better Auth endpoints, with an auth client plugin and access by organization role.
  - **Integrations:** Hono, Next.js, Express, Fastify, NestJS and tRPC helpers, and AI agent tool calls for MCP servers and the Vercel AI SDK.
  - **Queues and delivery:** encrypted context headers for Kafka, RabbitMQ and any queue; at-least-once delivery to webhook (Standard Webhooks), Kafka, RabbitMQ, Datadog, Splunk and S3 sinks, with a delivery lease, dead letters and health checks; OCSF and CloudEvents formats.
  - **Integrity and compliance:** signed checkpoints with `verify`; an append-only guard for Postgres, MySQL, SQLite and SQL Server; retention with signed prune records and a dry run, which never removes an event a sink hasn't sent; legal holds; CSV and NDJSON export; and per-person erasure by crypto-shredding.
