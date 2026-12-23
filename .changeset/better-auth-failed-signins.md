---
"opentrail": minor
---

The Better Auth plugin ties a failed sign-in by username or phone number to the account it was for, and records a wrong code at `/phone-number/verify` as a failed sign-in. Before, the first had the actor `unknown`, and the second wasn't recorded.
