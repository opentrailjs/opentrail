---
"opentrail": minor
---

`acceptLate()` now logs an `audit_log.late_accepted` event with who accepted the late event and why, and `verify()` checks those events against the signed revisions. Before, someone with access to the database could delete a late event together with the revision that covered it, and `verify()` passed.
