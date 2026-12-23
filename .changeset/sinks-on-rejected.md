---
"opentrail": minor
---

Every built-in sink now takes `onRejected`: with `"skip"`, it goes past an event the receiver refuses for good and keeps a dead letter for it. Before, only a sink of your own could, so one refused event held up a webhook, Datadog, Splunk, S3, Kafka or RabbitMQ sink until someone removed it.
