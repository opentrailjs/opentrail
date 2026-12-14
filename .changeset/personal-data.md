---
"opentrail": minor
---

Per-person erasure: with `personalData: { secret }`, each person's names, IP address, user agent, changes and metadata are encrypted with their own key. `audit.erase(id)` and `opentrail erase <id>` delete that key, so those details can't be read again while events, the append-only guard and `opentrail verify` stay unchanged. Erased parts come back removed, with `event.erased` set. Erasing refuses while a legal hold names the person, unless `ignoreHolds`.
