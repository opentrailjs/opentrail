---
"opentrail": patch
---

`opentrailHono` records the client's address in an app that has no proxy in front, on Node, Bun and Deno: when no header gives one, it takes the address of the connection. The feed's rate limit counts by it too, where such an app shared one count for everybody.
