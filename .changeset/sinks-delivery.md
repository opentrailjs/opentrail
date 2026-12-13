---
"opentrail": minor
---

Add sinks and delivery. A plugin with a `sink` gets every event after its transaction commits: the audit table is the outbox, and `audit.deliver()` (or a worker from `audit.startDelivery()`) sends the next batches and moves the sink's mark in the new `audit_delivery` table. Failed sinks are tried again with a growing wait and catch up from their mark, so nothing is lost. Delivery is at least once. Ships `webhookSink` and `verifyWebhook` in `opentrail/webhook` (signed with HMAC-SHA256) and `kafkaSink` in `opentrail/kafka`. Plugins can now add columns (`schema`, set in `event.fields`) and tables (`tables`), and `opentrail generate --config <file>` writes them for Drizzle and Prisma.
