---
"opentrail": minor
---

Send events to Splunk. `opentrail/splunk` adds `splunkSink`, which sends events to Splunk's HTTP Event Collector with the token as `Authorization: Splunk <token>`. Each event carries Splunk CIM field names (`action`, `status`, `user`, `src`, `http_user_agent`, `object`, `object_id`, `object_category`, `vendor_product`) and the whole event under `opentrail`; with `format: ocsf()` or `cloudEvents()` the formatted event is sent as it is, with `sourcetype` `opentrail:<format id>`. It takes `index`, `source`, `sourcetype`, `host` and indexed `fields`, splits requests at `maxBytes` (1 MB by default), explains Splunk's error codes, and with `ack` waits for indexer acknowledgment on its own channel before a batch counts as sent. `toSplunkEvent` and `toSplunkAuditEvent` are exported too. The action-verb table that OCSF uses moved to a small shared module, so the Splunk entry doesn't carry the formats.
