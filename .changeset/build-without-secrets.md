---
"opentrail": patch
---

`next build` works on a machine without your secrets, such as a Docker or CI build. A missing value for a webhook, Datadog, Splunk or S3 sink, for checkpoints or for personal data is a warning in the build's output there. The running app still refuses to start without it. An empty string, which GitHub Actions gives for a secret it doesn't have, now counts as missing everywhere.
