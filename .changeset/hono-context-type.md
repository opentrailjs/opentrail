---
"opentrail": patch
---

`opentrailHono`: `getActor: (c) => c.get("user")` compiles in TypeScript, as documented. The context type had only `req`, so reading the signed-in user was a type error. Pass `opentrailHono<Context<Env>>` to type `c` with your app's variables.
