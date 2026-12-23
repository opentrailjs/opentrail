---
"opentrail": minor
---

`betterAuthContext(auth)` works with the Express, Fastify and NestJS helpers. Before, it only knew a `Request` and a Hono context, and an Express app answered every request with a 500.
