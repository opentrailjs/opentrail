---
"opentrail": minor
---

`audit.query()` and `audit.export()` throw `INVALID_QUERY` when `organizationId` is passed but `undefined`, `null` or empty. It was read as no filter, so `audit.query({ organizationId: session.activeOrganizationId })` for someone with no active organization gave them every organization's events. To read every organization, leave `organizationId` out.
