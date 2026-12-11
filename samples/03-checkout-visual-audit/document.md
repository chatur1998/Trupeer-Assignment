# Checkout Flow Visual Audit & Redaction Checklist

**Audit Scope:** Enterprise Annual Upgrade Flow (`v4.2`) · **Reviewer:** Product & Compliance QA · **Status:** Action Required

This document captures the full-page enterprise checkout experience, underlying payment state transitions, and sensitive billing screens requiring visual redaction before external distribution.

## 1. Full-Page Checkout Walkthrough (Tall Capture)

The screenshot below captures the entire 6-section upgrade checkout flow in a single continuous frame (plan selection, billing entity & GSTIN, infrastructure add-ons, corporate card payment, security/DPA sign-off, and order confirmation). Review every section from top to bottom — including the legal fine print at the bottom (`Ref #CHK-TALL-BOTTOM-9921`).

![Full-page tall capture of the 6-section Acme Cloud enterprise checkout flow](./images/checkout-fullpage-tall.png)

### Visual & UX Findings from Full-Page Capture

| Section | Finding | Severity | Recommended Fix |
| --- | --- | --- | --- |
| Section 1 (Plan) | Active `Scale` card badge aligns cleanly, but `Custom` pricing lacks an inline "Talk to Sales" link | Low | Add secondary inline link under `Custom` |
| Section 2 (Tax) | GSTIN validation accepts lowercase characters silently without normalizing | Medium | Auto-uppercase and validate 15-char checksum |
| Section 3 (Add-ons) | Promo discount row (`SCALE2026`) doesn't show expiry date of multi-year lock | Low | Append `(locked through Dec 2028)` tooltip |
| Section 4 (Payment) | **CVC input displays raw digits (`842`) without masking**; helper text contrast is below WCAG AA | **High** | Mask CVC field immediately and darken helper copy |
| Section 5 (Security/DPA) | Go-live cutover window lacks timezone selector dropdown next to `UTC` | Low | Add local timezone preview tooltip |
| Section 6 (Summary) | Legal confirmation fine print at bottom is readable on desktop but tight on mobile | Medium | Increase line-height from `1.6` to `1.75` |

## 2. Payment State Machine Verification

To verify that aborted 3DS challenges and failed captures never leave orphaned seat allocations, the state diagram below tracks every allowed transition on `payment_intent_id`. *(Note: this diagram uses a transparent PNG background so it adapts cleanly onto light document surfaces.)*

![Transparent PNG state machine diagram showing checkout payment transitions from DRAFT_ORDER to CAPTURED, FAILED, and REFUNDED](./images/payment-state-diagram.png)

> **Invariant Check:** Transitioning from `AWAITING_3DS` to `FAILED / VOID` after the 10-minute challenge TTL must release reserved seats idempotently even if the user simultaneously submits a stale browser callback.

## 3. Sensitive Billing Record & Redaction Verification

Support and sales engineers frequently embed customer billing views inside troubleshooting docs. Before exporting this report for external review, open the screenshot below in the inline editor and verify that:

1. The **IBAN** (`DE89 3704...`), **PAN** (`AABCN4821K`), and **ERP Webhook Key** (`erp_secret_...`) can be cleanly obscured using the **blur** tool.
2. Callout **shapes** and **text** labels pointing to `INV-2026-0804 (Credit Applied)` remain pixel-aligned after saving, reloading, and exporting to PDF.
3. Cropping down to the **Recent Settlement Invoices** card preserves the original screenshot so the crop can later be adjusted or reset cleanly.

![Customer billing and payment record containing sensitive IBAN, PAN, and ERP webhook secret fields for redaction testing](./images/billing-redaction-screen.png)

### Redaction Sign-Off

- [x] Verify all test credentials shown in screenshots belong strictly to sandbox accounts.
- [ ] Apply blur over IBAN, Tax ID/PAN, and ERP Webhook Key in Screenshot #3.
- [ ] Export final PDF and verify blurred areas remain obscured, selectable text copies cleanly, and no screenshot splits across pages.
