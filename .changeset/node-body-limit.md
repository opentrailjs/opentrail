---
"opentrail": patch
---

Security: `toNodeHandler` no longer reads a request's body before the handler has decided about the request. It kept the whole body in memory first, so anyone, signed in or not, could send a very large one and use up the server's memory. The body is now read only when a plugin endpoint reads it, up to 1 MB. A larger one gets 413 with the new code `PAYLOAD_TOO_LARGE`. `toNodeHandler(audit, { bodyLimit })` sets another limit.
