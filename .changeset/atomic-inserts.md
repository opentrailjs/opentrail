---
"opentrail": minor
---

An insert that `withAudit` or `opentrailExtension` records commits together with its event, as updates and deletes do: Opentrail runs it in a transaction of its own when you don't have one open. So a row can't be there without its event, and a failed event write fails the insert. Before, the row stayed and the event was lost, and with `onError: "throw"` the insert failed while its row was there. `transaction: false` keeps the old way.
