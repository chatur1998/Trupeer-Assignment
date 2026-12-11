# Setting Up SAML 2.0 SSO & Role Permissions

This guide walks workspace administrators through configuring Okta SAML 2.0 single sign-on, mapping directory claims to workspace roles, and verifying least-privilege access before enforcing SSO across the organization.

> **Before you begin:** Keep at least one **Workspace Owner** break-glass account outside your enforced domain list until you confirm a successful test login in an incognito browser window.

## Prerequisites

Make sure the following items are ready in your identity provider before opening Acme Cloud settings:

1. Admin privileges in **Okta** (or Microsoft Entra ID / PingOne) with permission to create a new SAML 2.0 application.
2. Verified company email domains (for example, `@acme-corp.io` and `@acme-labs.com`).
3. Your security team's approved group naming convention for mapping roles automatically via SCIM.
   - `acme-security-owners` for break-glass owners
   - `acme-platform-admins` for IT and workspace administrators
   - `acme-product-editors-*` for active document creators

Reference documentation for SAML assertion formats is available in the [OASIS SAML 2.0 Core Specification](https://docs.oasis-open.org/security/saml/v2.0/).

## Step 1: Configure Identity Provider Metadata

Navigate to **Settings → Security → SSO & SAML 2.0**. Copy the **ACS URL** and **SP Entity ID** into your Okta application, then paste your IdP's **SSO Target URL** and **X.509 Signing Certificate** back into Acme Cloud.

![Workspace SAML 2.0 and SCIM settings showing ACS URL, SP Entity ID, bearer token, and X.509 certificate](./images/workspace-security-settings.png)

*Note: Before sharing this guide externally, make sure the SCIM bearer token and break-glass contact phone number in the screenshot above are blurred out.*

Use the table below to cross-check each field required by Okta during setup:

| Field in Acme Cloud | Okta SAML Field | Format / Example | Required |
| --- | --- | --- | --- |
| ACS URL | Single sign-on URL | `https://auth.acmecloud.io/v2/saml/<workspace>/acs` | Yes |
| SP Entity ID | Audience URI | `urn:acmecloud:sp:org_9f4k2m8p` | Yes |
| NameID Format | Name ID format | `urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress` | Yes |
| SCIM Token | Provisioning Bearer | `scim_live_...` (rotate every 90 days) | Optional |

## Step 2: Map SAML Attributes & Group Precedence

Open the **Attribute & Group Mapping** tab to bind XML assertion claims to user profile properties. Group rules are evaluated **top-to-bottom**, so always place narrower high-privilege groups above wildcard catch-all rules.

![SAML assertion claim mappings and IdP group to workspace role precedence rules](./images/saml-attribute-mapping.png)

When verifying an assertion payload during **Dry-Run Assertion**, confirm that `email` and `groups` appear cleanly in the decoded statement:

```xml
<saml:AttributeStatement>
  <saml:Attribute Name="http://schemas.xmlsoap.org/ws/2005/05/identity/claims/emailaddress">
    <saml:AttributeValue>rohan.mehta@acme-corp.io</saml:AttributeValue>
  </saml:Attribute>
  <saml:Attribute Name="http://schemas.acme.io/claims/groups">
    <saml:AttributeValue>acme-platform-admins</saml:AttributeValue>
    <saml:AttributeValue>sso-beta</saml:AttributeValue>
  </saml:Attribute>
</saml:AttributeStatement>
```

## Step 3: Verify Role Permissions & Enforce SSO

Before toggling **Enforce SAML SSO for verified domains**, review the workspace capability matrix with your security lead so default fallback seats remain read-only (`Viewer`) while product teams receive `Creator` access.

![Workspace RBAC capability matrix across Owner, Admin, Creator, Reviewer, and Viewer roles](./images/role-permissions-matrix.png)

### Go-Live Verification Checklist

- Confirm `Test Connection` returns `200 OK` with a valid X.509 signature fingerprint match.
- Sign in as a non-admin pilot user in a private window and verify their assigned role matches their IdP group.
- Confirm an existing password user on `@acme-corp.io` is redirected to Okta once enforcement is toggled on.
- Schedule a calendar reminder 30 days ahead of the X.509 certificate expiration date to perform a zero-downtime dual-cert rollover.
