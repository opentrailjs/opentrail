---
"opentrail": patch
---

`opentrailTools` works with a tool whose plain function returns a stream, such as `execute: (input) => report(input)` with an `async function* report`. The model got `{}` instead of the result. It now gets the stream's last value, as from the AI SDK itself.
