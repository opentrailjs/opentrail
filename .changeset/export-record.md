---
"opentrail": patch
---

- `audit_log.exported` records the IP, user agent, request id and trace id your middleware set with `withContext`, and without them reads the IP as `rateLimit.clientIp` says. Behind Cloudflare or two proxies it had the proxy's IP.
- A download stops reading from the database when the client goes away, as the docs say, and isn't recorded as downloaded.
