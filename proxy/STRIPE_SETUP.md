# Stripe and Resend setup (owner)

Two parts. **Part A** tests the whole payment flow on your computer with a Stripe sandbox: no account activation, no domain verification, and the live proxy stays untouched (real users never see the paywall). **Part B** is only for going live. Names match `config.ts`, `pay.ts` and `mail.ts`. Contract: `../PAYMENTS_PLAN.md`.

Used below: live proxy `https://efatura-rescue-proxy.fly.dev`, site `https://efatura-rescue.fly.dev` (`SITE_URL` in `fly.toml`), local proxy `http://localhost:8790` (the address the dev extension build uses).

# Part A: test

## 1. Stripe sandbox

[Create the account](https://dashboard.stripe.com/register), country **Portugal**. The sandbox (test mode) works at once. Do not activate the account yet (step 9).

## 2. Payment methods

Open [Settings, Payment methods](https://dashboard.stripe.com/settings/payment_methods) in test mode and turn on **Cards** and **MB WAY**.

What the code relies on (`pay.ts` sends `payment_method_types` = `card`, `mb_way`, all in `eur`):

- MB WAY needs EUR and at least 0.50 EUR ([MB WAY](https://docs.stripe.com/payments/mb-way)). `PASS_PRICE_EUR` already has a 0.50 floor.
- Stripe shows MB WAY only to customers in Portugal. Others see card only.
- MB WAY confirms immediately: the buyer approves in the app within 4 minutes and the Checkout page waits. Card is immediate too, so `checkout.session.completed` always carries a paid session.

## 3. Terms URL

1. Deploy the site so the terms page is online: `fly deploy -c site/fly.toml` (from `site/`). The seller placeholders can stay for testing.
2. Open [Settings, Public details](https://dashboard.stripe.com/settings/public) and set **Terms of service** to `https://efatura-rescue.fly.dev/termos.html`. Checkout needs it because the code uses `consent_collection[terms_of_service]=required`; a missing URL is the first thing to check if session creation fails with a 400 ([docs](https://docs.stripe.com/payments/checkout/custom-components)).
3. The text next to the tick box comes from the code (14-day withdrawal wording plus a link to the terms). Nothing to set in the Dashboard. Logo and colour under Settings, Branding are optional.

## 4. Test API key

Use a restricted key, not the secret key. The code calls only these endpoints:

| Call in `pay.ts` | Permission |
|---|---|
| `POST /v1/checkout/sessions` (create) | Checkout Sessions: **Write** |
| `GET /v1/checkout/sessions`, `GET /v1/checkout/sessions/{id}` (refund and dispute lookup, `/v1/unlock`, `/v1/recover`) | Checkout Sessions: Read (included in Write) |
| `GET /v1/checkout/sessions/{id}?expand=payment_intent.payment_method` (daily sales email) | PaymentIntents: **Read**, PaymentMethods: **Read** |

1. Open [API keys](https://dashboard.stripe.com/apikeys) in test mode, click **Create restricted key**, start from zero permissions ([docs](https://docs.stripe.com/keys/restricted-api-keys)).
2. Name it `efatura-rescue-proxy`, set the three permissions above, leave everything else **None**.
3. Click **Create key** and copy the value now (`rk_test_...`). It cannot be shown again.

If the sales email shows `?` for the amount, method or buyer email, the expand permissions are missing. Everything else keeps working.

## 5. Resend (test sending)

1. Create a [Resend](https://resend.com) account with the email that should receive the test mails (for example `info@cre8ivepixellabs.com`).
2. Create an API key on [API keys](https://resend.com/api-keys) with **Sending access**. Copy it now (`re_...`).
3. Without a verified domain, Resend sends only from `onboarding@resend.dev` and only to your own account email ([docs](https://resend.com/docs/knowledge-base/403-error-resend-dev-domain)). That is enough for testing: use `MAIL_FROM='e-Fatura Rescue <onboarding@resend.dev>'`, set `OWNER_EMAIL` to your account email, and pay the test checkouts with that same email so the recovery mail can reach you.

## 6. Database migration

Run `003_pay.sql` (adds the `unlocks` and `pay_daily` tables and the `paid` spend pool). It only adds tables and a pool, so the live proxy keeps working:

```sh
cd proxy && DATABASE_URL=... bun run migrate
```

## 7. Run it locally

Three terminals, from `proxy/`:

```sh
# 1. Forward Stripe events to the local proxy. It prints a whsec_... secret; use it below.
stripe listen --forward-to localhost:8790/v1/stripe/webhook --events checkout.session.completed,charge.refunded,charge.dispute.created

# 2. The proxy with payments on (only on your computer).
PORT=8790 FLAG_PAY=true DATABASE_URL=... OPENROUTER_KEY=... NIFPT_KEY=... ALLOWED_EXTENSION_ID=<dev id> \
PASS_SECRET=$(openssl rand -hex 32) PASS_TOKEN_SECRET=$(openssl rand -hex 32) \
STRIPE_SECRET_KEY='rk_test_...' STRIPE_WEBHOOK_SECRET='whsec_... from stripe listen' \
RESEND_API_KEY='re_...' MAIL_FROM='e-Fatura Rescue <onboarding@resend.dev>' OWNER_EMAIL='<your Resend account email>' \
bun server.ts

# 3. The mock portal page.
cd ../demo && bun server.ts
```

Install the [Stripe CLI](https://docs.stripe.com/stripe-cli) and run `stripe login` first. Load the dev build of the extension as described in `extension/README.md` (dev manifest, `PROXY_URL` pointed at `http://localhost:8790`). The server refuses to start with `FLAG_PAY=true` if any Stripe or Resend value is missing, or if `PASS_TOKEN_SECRET` is under 16 characters. `stripe trigger` events carry no `metadata.code`, so test with real Checkout payments.

## 8. Test checklist

Test values: [cards](https://docs.stripe.com/testing) (`4242 4242 4242 4242`, expiry `12/34`, any CVC; 3D Secure `4000 0000 0000 3220`; decline `4000 0000 0000 0002`), [MB WAY](https://docs.stripe.com/payments/mb-way/accept-a-payment?payment-ui=checkout).

- [ ] **Card.** Pay with `4242...`. The extension unlocks.
- [ ] **MB WAY.** Phone `+351911111112` succeeds after about 30 seconds and unlocks. `+351911111113` to `+351911111116` fail with a decline; the row stays locked. Any other number succeeds at once. (If MB WAY is not offered, check the toggle in step 2.)
- [ ] **Forged webhook.** `curl -i -X POST http://localhost:8790/v1/stripe/webhook -H 'Stripe-Signature: t=1,v1=00' -d '{}'` returns `400 bad_signature`.
- [ ] **Activation limit.** Enter a paid code in the options page on 3 browser profiles; the 4th returns `409 activation_limit`.
- [ ] **Recovery.** In options, "Recuperar por email" with the email used in a paid test checkout: the code arrives. An unknown email gets the same on-screen answer and no email.
- [ ] **Refund and dispute.** Fully refund a test payment in the Dashboard: the code answers `410 revoked`. A partial refund does not revoke. Pay with the [dispute test card](https://docs.stripe.com/testing#disputes) to see `charge.dispute.created` revoke the code.
- [ ] **Sales email.** Keep the proxy running past 00:00 UTC (it checks every 10 minutes and reports earlier days only): `OWNER_EMAIL` gets one email listing each paid test session with amount, method, session ID and buyer email, none showing `?`.
- [ ] **Free counter:** the 26th auto-fill shows "Usar"; re-running the same invoices does not count twice; a paid user is still served when the free budget is used up.
- [ ] **Daily totals** hold only counts and buckets, with no NIF, email or install ID.

# Part B: go live

## 9. Activate the Stripe account

Start this about a week before launch; review can take days. Dashboard, "Activate your account". Choose the individual / sole proprietor business type and give your details as the activity is registered (NIF, address, ID document, IBAN for payouts). See [Set up your account](https://docs.stripe.com/get-started/account/set-up) and [accepted documents](https://docs.stripe.com/acceptable-verification-documents). The payout IBAN must be in your name or your business name ([bank ownership rules](https://support.stripe.com/questions/verify-your-bank-account-ownership)).

Fill the seller name, NIF and address on `site/termos.html` and `site/en/terms.html`, and redeploy the site.

## 10. Resend domain

1. [Add a domain](https://resend.com/docs/add-a-domain) on [Domains](https://resend.com/domains). You need DNS access, so `fly.dev` does not work; use a subdomain of `cre8ivepixellabs.com`, for example `updates.cre8ivepixellabs.com` ([subdomains](https://resend.com/docs/dashboard/domains/introduction#subdomains)).
2. Add the SPF and DKIM records Resend shows, plus a [DMARC](https://resend.com/docs/dashboard/domains/dmarc) record, and wait until the domain says **Verified**.
3. Create a new API key with **Sending access**, limited to that domain. `MAIL_FROM` becomes, for example, `e-Fatura Rescue <noreply@updates.cre8ivepixellabs.com>`.

## 11. Live Stripe settings

Switch the Dashboard to live mode, then:

1. Turn on **Cards** and **MB WAY** (as step 2; the toggles are per mode).
2. Create a live restricted key with the same three permissions (as step 4): `rk_live_...`.
3. Open the Webhooks tab in [Workbench](https://dashboard.stripe.com/webhooks), click **Create an event destination** ([docs](https://docs.stripe.com/webhooks)). Events from **Your account**, payload style **Snapshot** (not Thin; `pay.ts` reads `event.data.object`), default API version. Select exactly `checkout.session.completed`, `charge.refunded` and `charge.dispute.created`. Destination **Webhook endpoint**, URL `https://efatura-rescue-proxy.fly.dev/v1/stripe/webhook`. Click **Reveal secret** and copy `whsec_...`.

## 12. Fly secrets and deploy

Run the 003 migration first (step 6) if the live database is not the one you tested against. From the repo root; quote `MAIL_FROM`:

```sh
fly secrets set -c proxy/fly.toml \
  STRIPE_SECRET_KEY='rk_live_...' \
  STRIPE_WEBHOOK_SECRET='whsec_...' \
  RESEND_API_KEY='re_...' \
  MAIL_FROM='e-Fatura Rescue <noreply@updates.cre8ivepixellabs.com>' \
  OWNER_EMAIL='info@cre8ivepixellabs.com' \
  PASS_TOKEN_SECRET=$(openssl rand -hex 32)
```

Changing `PASS_TOKEN_SECRET` later invalidates every issued token. Deploy with `fly deploy . -c proxy/fly.toml` and keep one machine.

## 13. Turn payments on

1. Per the plan, wait until watched runs on real accounts show fewer than 5% corrections.
2. Set `FLAG_PAY = "true"` in `proxy/fly.toml` under `[env]` and deploy (or `fly secrets set -c proxy/fly.toml FLAG_PAY=true`).
3. Make one real 3.99 EUR payment with your own card, check the unlock and the sales email next day, then refund it in full.
