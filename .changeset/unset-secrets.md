---
"opentrail": minor
---

A secret that isn't set is an error instead of a weaker setup. `webhookSink({ secret: process.env.X })` sent its requests without a signature when the variable was missing, and `checkpoints: { privateKey: process.env.X }` signed with the shared secret. Both now throw a `CONFIG` error at startup, as do an S3 access key, a Datadog `apiKey` and a Splunk `token`. To send webhooks without a signature, leave `secret` out. The types of these options take what `process.env` gives, so you can drop the `!`, and `verifyWebhook` does too. In a list of secrets, one after the first may be missing, so you can take an old one out of the environment before you change the code.
