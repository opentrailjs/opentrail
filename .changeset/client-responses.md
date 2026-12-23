---
"opentrail": minor
---

The client says so when something else than the audit endpoint answers, such as a login page or a wrong `baseURL`: an `OpentrailClientError` with the code `INVALID_RESPONSE`. Before, `feed()` failed with "Cannot read properties of undefined", and `download()` saved the page as the export. A `NETWORK_ERROR` keeps the reason in `cause`.
