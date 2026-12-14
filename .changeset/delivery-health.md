---
"opentrail": minor
---

Delivery health: `audit.deliveryHealth()` reports each sink's lag, waiting events and failed tries in a row; `opentrail health` prints them and exits with 1 when a sink is failing or behind; `opentrail/metrics` exports them as OpenTelemetry metrics from your own meter; and `startDelivery({ onReport })` gets each run's report. Reports for a sink skipped before its next try now say `waiting: true`.
