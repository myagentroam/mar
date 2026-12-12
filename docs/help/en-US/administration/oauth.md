---
title: Configure OAuth 2.0 SSO
lastUpdated: 2026-12-12
---

# Configure OAuth 2.0 SSO

OAuth management requires Enterprise licensing and System Administrator access. Configuring sign-in does not grant access to resources. Prepare a provider application, a client ID and secret, and a field that uniquely identifies each user.

Configure an OAuth 2.0 authorization-code provider; automatic OIDC discovery is not supported. The callback path (`/api/oauth/<providerKey>/callback`) uses `MAR_PUBLIC_ORIGIN`; the provider may require HTTPS. Never include raw tokens or user-information responses in screenshots or support requests.

**Editing the configuration disables this sign-in option until it passes another test and you enable it again.** Keep an alternative administrator sign-in available. Automatic account creation is off by default. If enabled, new users join the root organization as Members. Confirm that policy before turning it on.

1. In **Admin → OAuth**, choose a unique provider key and the display name users should see on the sign-in page.
2. Enter the HTTPS authorization, token, and user-information endpoints. Set up client authentication, PKCE, scopes, and field mappings. When editing other settings, leave the client secret blank to retain it.
3. Save the configuration and register the full callback URL shown in the form with the identity provider. Select the test action. If it fails, compare `MAR_PUBLIC_ORIGIN`, the callback allowlist, HTTPS endpoints, JSON Pointer mappings, and client settings.
4. After the test succeeds, enable the provider. Check for its display name on the sign-in page and verify that authentication returns to MyAgentRoam with the intended account.

Account linking returns to **Account Security** with the result. If the identity is already linked to another account, use the original account or contact the administrator. Don't bypass ambiguous email matches or invalid state errors. A frozen Enterprise license blocks new bindings, email matching, and automatic account creation. Eligible users with existing bindings may still sign in.
