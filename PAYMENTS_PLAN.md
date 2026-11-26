# Paid tax-year pass + tracking (2027)

## Problem
Users with many invoices cannot pay to have the rest filled in automatically, and we cannot see where people drop off between install and payment.

## Solution
- **Free tier and price:** the first 25 auto-fills of each IRS season are free. After that, rows show the best guess plus "Usar". €3.99 unlocks the season, labelled "IRS 2027 (faturas de 2026)".
- **Payment:** Stripe Checkout with MB WAY and card. The extension sends a random code with the checkout. The Stripe webhook marks that code as paid, and the proxy returns a signed season token.
  - The token is kept in `chrome.storage.sync` and in local storage.
  - Lost codes are recovered by email through Resend.
  - Invoices are issued by hand on the Portal das Finanças from a daily sales email.
- **Tracking:** every funnel step goes into the existing anonymous daily totals (users can opt out). Revenue comes from Stripe on the server.
- **Go-live:** payments stay off with `flags.pay` until watched runs on real accounts show fewer than 5% corrections.

## Files to Modify
- `proxy/migrations/003_pay.sql`: new `unlocks` table holding the hashed code, the season, the activation count, the Stripe session ID and the payment time. No email, no install ID.
- `proxy/pay.ts` (new):
  - `POST /v1/checkout` creates the Stripe Checkout page. It includes a consent tick for the 14-day withdrawal right on digital content, and a link to the terms.
  - `POST /v1/stripe/webhook` receives the payment confirmation (signature checked).
  - `GET /v1/unlock` returns the token, for at most 3 activations per code.
  - `POST /v1/recover` asks Stripe for paid sessions with the given email and emails the code. It always answers the same way, so it cannot be used to check which emails have paid.
- `proxy/mail.ts` (new):
  - Sends through Resend: the recovery code, and a daily sales email to the owner.
  - No email address is stored by us.
- `proxy/app.ts`, `config.ts`, `fly.toml`, `README.md`:
  - New routes.
  - Paid tokens use their own budget pool, so a paid user is never stopped by the free daily cap.
  - Server backstop: at most 40 free auto-fills per pass per day.
  - Config: `PASS_PRICE_EUR=3.99`, `FREE_AUTO_PER_SEASON=25`, `PAID_POOL_EUR`, plus the Stripe and Resend keys.
- `extension/lib/license.js` (new):
  - Free-tier counter per season, counted per invoice so re-running the same invoices does not count twice.
  - Token storage and check, polling after checkout, recovery request.
- `extension/content.js`:
  - Rows past the free limit get "Usar".
  - The panel shows "Faltam N faturas – Desbloquear por €3,99", and a pending state while a payment is unconfirmed.
  - The end-of-run question "Pagaria €3,99?".
- `extension/options.html`, `options.js`: "Já pagou? Introduza o código" (enter the code), and "Recuperar por email" (recover by email).
- `extension/lib/events.js` and the proxy event schema: add the counters listed under Tracking.
- `site/obrigado.html` (page shown after payment), `site/termos.html` (terms, refunds, seller identity), `site/faq.html` (payment, recovery, refunds, privacy link).
- Privacy pages, `store/data-disclosure.md`, `store/listing.*.md`, `ARCHITECTURE.md`:
  - Name Stripe and Resend as processors.
  - List the new event counters.
  - Pricing text in the listing.

## Tracking (anonymous daily counts, nothing per person)
- **Funnel:** portal opened, run started, run completed, free limit reached, paywall shown, checkout clicked, paid (from the Stripe webhook), unlocked, recovery requested, recovery succeeded.
- **Quality:** rows filled automatically, rows needing review, rows the user corrected (the category they changed to), "Usar" clicks, page-check failures, proxy errors and limits by reason.
- **Demand:** pending invoices per run in buckets (≤20, 21–50, 51+), and the answers to "Pagaria €3,99?".
- **Retention:** returned within 60 days (yes/no), and runs per season in buckets (1, 2–3, 4+).
- **Revenue (server):** sales, refunds and chargebacks per day, from Stripe.

## Verification
- Stripe test mode: MB WAY and card each unlock the extension. A forged webhook is rejected. The 4th activation of a code is refused.
- Recovery: an unknown email gets the same answer as a known one. A known email receives the code.
- Free counter: the 26th auto-fill gets "Usar". Re-running the same invoices does not count twice. A paid user is still served when the free budget is used up.
- The daily totals contain only counts and buckets, with no tax number, email or install ID next to them.

## Owner steps
- Open a self-employed activity (art. 53 VAT exemption), and ask your contabilista about the invoicing deadline and invoices to a buyer with no tax number.
- Create a Stripe account with MB WAY and cards turned on. Set up Resend on the sending domain.
- Decide what seller identity and address to publish on the terms page.
