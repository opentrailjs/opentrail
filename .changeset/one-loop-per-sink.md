---
"opentrail": minor
---

A slow or hung sink no longer holds up the others. `startDelivery()` waited for every sink before its next run, and nothing limited a `send` of your own, so one receiver that never answered stopped delivery to all of them.

- Each sink now runs at its own pace. `onReport` is called after each run of a sink, so its report holds one sink. `deliver({ sinks })` waits only for the sinks it names.
- A sink has a `timeout`, 2 minutes by default: a `send` that takes longer counts as failed and is sent again later. `send` also gets a `signal` that aborts then, to pass to `fetch`. The built-in sinks keep the limits they had.
- A process renews its lease while a send goes on. Before, a send longer than `delivery.lease` was started again by another process, which ran past the lease as well, and the batch never got through.
- `stop()` ends after the batch in flight, as the docs said. It went on for up to 50 batches.
