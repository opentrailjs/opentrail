---
"opentrail": patch
---

`opentrailAudit` records sign-ins with `@better-auth/sso` (OIDC and SAML), with `deviceAuthorization()`, and with any other plugin that starts a session. It knew sign-ins by a list of paths, and those weren't in it, so an organization that signs in through its own identity provider had no `user.signed_in` events. SSO events have the `provider` in their metadata.
