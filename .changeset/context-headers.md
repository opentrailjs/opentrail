---

## "opentrail": minor

Carry the context through queues and background jobs. `audit.contextHeaders()` returns a signed `opentrail-context` header with the actor, organization, request id, trace id and IP, and `audit.withHeaders(headers, fn)` checks it in the worker and runs `fn` with that context. A changed or expired header is not trusted: events record the system actor and `context.contextHeader`. New options `contextSecret` (one secret, or a list for rotation) and `contextMaxAge`. Events gain `context.traceId`, read from a W3C `traceparent` header by `requestContext` and the framework helpers. Adds `definePlugin`, `parseTraceparent`, `generateTraceId` and `CONTEXT_HEADER`.
