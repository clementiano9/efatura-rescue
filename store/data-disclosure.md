# Chrome Web Store: privacy tab answers

Paste each block into the matching field of the developer dashboard (Item → Privacy). Written to the proxy contract in `ARCHITECTURE.md` ("Proxy API contract (v1)") and to `extension/manifest.json`: required host = the proxy, the three provider hosts optional, no localhost match.

## Single purpose

> e-Fatura Rescue has one purpose: to help a taxpayer sort their pending invoices on the "resolver pendências" page of the Portuguese e-Fatura portal into IRS deduction categories. On that page, it reads each pending invoice, picks a category, presses that category's button when it is confident and marks the row for the user when it is not. It never presses the portal's Submit button; the user reviews and submits. The extension does nothing on any other page.

## Permission justifications

**storage**
> Keeps, on the user's device (chrome.storage.local): the settings (language, the daily-totals switch, the own-key switch and keys), a random install ID and install date, a signed install pass, the switches received from the server, merchants waiting for a lookup, the day's usage counts until they are sent, the season's free auto-fill counter and, in own-key mode, the answers and lookups obtained. If the user starts the season pass, it also keeps the random unlock code and the payment status. The paid pass is also in chrome.storage.sync, so a paying user keeps it on their other Chrome profiles.

**alarms**
> Schedules four background jobs: sending the day's anonymous usage totals (no identifier); re-checking invoices that were waiting for a merchant lookup so their rows can be updated without the user reloading the page; polling the payment status after the user starts checkout; and, only in own-key mode, working through the merchant-lookup queue at the lookup service's rate limit.

**Content script matches: `https://faturas.portaldasfinancas.gov.pt/resolverListaPendenciasAdquirenteForm.action*` and `https://faturas.portaldasfinancas.gov.pt/resolverListaPendenciasAdquirente.action*`**
> These are the two URLs of the e-Fatura page that lists pending invoices. The content script runs only there. It reads the invoice rows, fetches each invoice's VAT lines from the same portal with the user's existing session, shows the extension's panel and presses category buttons. It never presses Submit. It is limited to these two exact paths, not the whole portal.

**Host permission: `https://efatura-rescue-proxy.fly.dev/*`**
> Our own server. It holds the API keys so users need none. For each invoice it receives only the merchant's tax number, the share of each VAT rate, an exempt flag and counts of categories already chosen, and returns a category and a confidence. It also returns on/off switches (booleans and an optional message, never code). For the paid season pass, it creates the payment page from a random unlock code, confirms the payment, returns the signed pass and, if the user types their email to recover a lost code, emails the code. The email is used for that request only and is not stored.

**Optional host permissions: `https://openrouter.ai/*`, `https://api.typesafe.ai/*`, `https://www.nif.pt/*`**
> Requested only when a user turns on the advanced "use my own key" setting. With their own keys, the extension calls the AI classifier (Jev) and the public merchant lookup directly instead of through our server, with the same reduced fields. Users who do not turn on this setting never grant these hosts.

**web_accessible_resources (`lib/logic.js`, `icons/mark-white.png`), if the reviewer asks**
> The content script imports the shared classification code and shows the extension's mark in its panel. Exposed to the portal origin only.

## Remote code

> No, I am not using remote code.

Justification if asked:
> All JavaScript ships in the package. The server's `/v1/flags` response is JSON with booleans and an optional text message; it never contains code, selectors or URLs to load.

## Data usage: what user data is collected

Tick these:

| Category | Tick | Why |
|---|---|---|
| Personally identifiable information | **Yes** (see note) | We do not collect the user's name, NIF or address. If the user asks to recover a lost unlock code, the extension sends the email they type to our server, which uses it for that request and does not store it. The install ID is random and is not stored raw. |
| Health information | No | We do not collect health records. |
| **Financial and payment information** | **Yes** | The extension reads the user's invoices (amounts, VAT lines) on the page, and sends invoice-derived data to our server: the merchant's tax number, the share of each VAT rate and an exempt flag. Amounts stay in the browser. Payment for the season pass happens on the payment provider's own page in a new tab; the extension and our server never receive card or MB WAY details. |
| Authentication information | Owner decision (see note) | The extension uses the portal session already open in the tab. It never reads or sends passwords or cookies. Own API keys stay in local storage. The random unlock code (a licence key, not a password) is sent to our server to activate the pass. |
| Personal communications | No | |
| Location | No | No location is collected. The IP address is seen during a request, as with any request, and is not stored by our code. For rate limits, a salted code of the truncated IP is kept in server memory for the day, then discarded. Per-install request counters are also kept in server memory only and cleared at 00:00 UTC. |
| Web history | No | Runs only on the two portal pages above. |
| User activity | **Yes** (see note) | Daily totals count runs, rows filled in, corrections, Submit clicks and the season-pass funnel, with no identifier. See the counters below. |
| **Website content** | **Yes** | The content script reads the invoice rows and VAT lines shown on the portal page. |

> **Note, PII (sole traders):** some merchant NIFs belong to sole traders and are personal data of those merchants (not of the user). The privacy policy says so.
>
> **Note, PII (email):** the typed email goes to our server and the email provider only to send the recovery email. Tick "Personally identifiable information" so the disclosure matches the code, even though nothing is stored.
>
> **Note, authentication information (owner decision):** the unlock code works like a licence key. Recommended: tick it to avoid a mismatch finding.
>
> **Note, user activity:** the daily totals are aggregate counts with no identifier, sent once a day and switchable off. Tick "User activity".

### Anonymous daily counters (extension, no identifier)

Existing: runs started, rows shown, rows filled, rows answered, rows corrected, second passes, Submit clicks.
Added for the season pass:
- **Funnel:** portal opened, runs completed, free limit reached, paywall shown, checkout clicked, unlocked, recovery requested.
- **Quality:** rows needing review, "Use" clicks, rows corrected to each category (count per category), page-check failures, proxy errors, proxy limits (count per reason).
- **Demand:** pending invoices per run in bands (up to 20, 21 to 50, 51 or more), "Would you pay €3.99?" answers (yes or no).
- **Retention:** returned within 60 days (yes or no), runs per season in bands (1, 2 to 3, 4 or more).

Server only (from the payment provider, no personal data): payments, completed recoveries, sales, refunds and chargebacks per day.

## Service providers (by category)

| Category | Role | What it receives |
|---|---|---|
| Hosting (Paris) | Runs the proxy | Request metadata as any host (IP, time); our code stores none |
| Database (EU) | Proxy database | Only the tables in the privacy policy |
| AI classification service | Classification | Merchant details, VAT shares, exempt flag, category counts |
| Public company lookup | Merchant lookup | The merchant's NIF |
| **Payment provider** | Takes the season-pass payment (MB WAY, card), sends payment, refund and dispute events, finds payments by email for recovery. Independent controller for payment data. | The email and payment details the buyer types on its page; the unlock code, in the session metadata (this is how recovery by email works) |
| **Email provider** | Sends the code-recovery email and the owner's daily sales summary | The recipient address and the message (the code; for the owner, amount, method, payment session ID and buyer email) |

We store no email address. The paid-pass table holds a SHA-256 fingerprint of the code, the season, the activation count, the payment session ID, the status and the payment time. Unpaid rows are deleted 30 days after creation. Paid and revoked rows are deleted 12 months after the season ends (season 2027 ends 31 Dec 2027, so on 1 Jan 2029). The daily sales totals hold counts only and are kept.

## Pricing

Free: the first 25 auto-fills of each IRS season. Paid: €3.99, one payment, unlocks the season "IRS 2027 (2026 invoices)", 3 activations. State this in the listing (both languages), as the store requires paid features to be disclosed.

## Limited Use certifications

Tick all three:

- [x] I do not sell or transfer user data to third parties, outside of the approved use cases.
- [x] I do not use or transfer user data for purposes that are unrelated to my item's single purpose.
- [x] I do not use or transfer user data to determine creditworthiness or for lending purposes.

Why they hold: data goes only to the proxy, its database, the AI classification service, the public company lookup, and (for the season pass) the payment and email providers, each needed to pick the category, take the payment or send the code. Nothing is sold, shared for ads or used for anything other than sorting the user's invoices.

## Privacy policy URL

> `https://efatura-rescue.fly.dev/privacidade.html`

`https://efatura-rescue.fly.dev/privacidade.html` (Portuguese, links to `/en/privacy.html`). The domain is the production app of `site/fly.toml` (also `SITE_URL` in `proxy/fly.toml`). `site/Dockerfile` copies `privacidade.html`, `termos.html`, `faq.html`, `obrigado.html` and `en/`. The terms URLs for the listings are `https://efatura-rescue.fly.dev/termos.html` (pt) and `https://efatura-rescue.fly.dev/en/terms.html` (en).

> The terms pages still show visible placeholders for the seller identity (`[[SELLER_*]]`). Fill them before you paste the URL into the dashboard; a reviewer reads the live page.
