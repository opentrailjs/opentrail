---
"opentrail": patch
---

`opentrailFastify` sees the user that a route's own `preHandler`, or a `preHandler` hook of the plugin the route is in, sets. Before, only the app's own hooks ran early enough, and events from other routes had the actor `system`.
