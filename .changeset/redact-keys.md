---
"opentrail": minor
---

Redaction hides more secrets, and fewer values that aren't:

- Hidden by default now: `pass`, `dbPass`, `smtpPass`, `passcode`, `mfaCode`, `verificationCode`, `securityCode`, `signingKey`, `encryptionKey`, `creditCard`, `socialSecurity`, `bankAccountNumber` and `routingNumber`.
- `true` and `false` are kept under a default key, as in `hasPassword: true`, and so are token counts, as in `maxTokens: 4096`.
- Your own keys work in any language. A key such as `密码` or `ስልክ` hid every value of every event. A key with no letters or digits now fails at startup.
