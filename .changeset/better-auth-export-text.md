---
"opentrail": patch
---

`authClient.audit.export()` gives the file as text in both formats, and its type says so. Before, the type said `Response`, CSV came as a string and NDJSON as a `Blob`.
