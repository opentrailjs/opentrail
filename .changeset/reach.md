---
"opentrail": minor
---

Add `opentrail/kysely`, an adapter for Kysely on Postgres, MySQL, SQLite and SQL Server, and `opentrail migrate`, which creates the audit tables or adds what new plugins need, after showing the SQL. `opentrail generate --adapter kysely` writes the same SQL to a file, and `--provider mssql` covers SQL Server. Add context helpers for more frameworks: `opentrailExpress` from `opentrail/express`, `opentrailFastify` from `opentrail/fastify`, `OpentrailInterceptor` from `opentrail/nestjs` and `opentrailTrpc` from `opentrail/trpc`. Adapters can now offer `schema.migrate()`.
