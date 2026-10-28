# Chrome Web Store: privacy tab answers

Paste each block into the matching field of the developer dashboard (Item → Privacy). Written to the proxy contract in `ARCHITECTURE.md` ("Proxy API contract (v1)") and the store manifest the extension work will produce.

> **TODO-VERIFY (manifest):** the current `extension/manifest.json` (0.1.0) still lists `openrouter.ai`, `api.typesafe.ai` and `www.nif.pt` as required hosts, and a `http://localhost:3210/*` content-script match and web-accessible-resource match. The answers below assume the store build has: required hosts = the portal page matches + `{{PROXY_HOST}}`; the three provider hosts moved to `optional_host_permissions`; the localhost matches removed. Re-check every field against the final manifest before submitting.

## Single purpose

> e-Fatura Rescue has one purpose: to help a taxpayer sort their pending invoices on the "resolver pendências" page of the Portuguese e-Fatura portal into IRS deduction categories. On that page, it reads each pending invoice, picks a category, presses that category's button when it is confident and marks the row for the user when it is not. It never presses the portal's Submit button; the user reviews and submits. The extension does nothing on any other page.

## Permission justifications

**storage**
> Keeps the user's settings (language, the daily-totals switch, optional own API keys in advanced mode), a random install ID used only for the per-install daily cap, a signed install pass, and the day's usage counts until they are sent. All of it stays in chrome.storage.local on the user's device.

**alarms**
> Runs one scheduled task a day to send the day's anonymous usage totals (no identifier), and re-checks invoices that were waiting for a merchant lookup so their rows can be updated without the user reloading the page.

> TODO-VERIFY: confirm which jobs use `chrome.alarms` in the final build (daily totals, the amber-row re-ask after `retryAfter`). Remove any reason that no longer applies.

**Content script matches: `https://faturas.portaldasfinancas.gov.pt/resolverListaPendenciasAdquirenteForm.action*` and `https://faturas.portaldasfinancas.gov.pt/resolverListaPendenciasAdquirente.action*`**
> These are the two URLs of the e-Fatura page that lists pending invoices. The content script runs only there. It reads the invoice rows, fetches each invoice's VAT lines from the same portal with the user's existing session, shows the extension's panel and presses category buttons. It never presses Submit. It is limited to these two exact paths, not the whole portal.

**Host permission: `{{PROXY_HOST}}`** (e.g. `https://<proxy-app>.fly.dev/*`, TODO-VERIFY final hostname)
> Our own server. It holds the API keys so users need none. For each invoice it receives only the merchant's tax number, the share of each VAT rate, an exempt flag and counts of categories already chosen, and returns a category and a confidence. It also returns on/off switches (booleans and an optional message, never code).

**Optional host permissions: `https://openrouter.ai/*`, `https://api.typesafe.ai/*`, `https://www.nif.pt/*`**
> Requested only when a user turns on the advanced "use my own key" setting. With their own keys, the extension calls the classifier (Jev via OpenRouter or TypeSafe) and the nif.pt merchant lookup directly instead of through our server, with the same reduced fields. Users who do not turn on this setting never grant these hosts.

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
| Personally identifiable information | No (see note) | We do not collect the user's name, NIF, email or address. The install ID is random and is not stored raw. |
| Health information | No | We do not collect health records. |
| **Financial and payment information** | **Yes** | The extension reads the user's invoices (amounts, VAT lines) on the page, and sends invoice-derived data to our server: the merchant's tax number, the share of each VAT rate and an exempt flag. Amounts stay in the browser. |
| Authentication information | No | The extension uses the portal session already open in the tab. It never reads or sends passwords or cookies. Own API keys stay in local storage. |
| Personal communications | No | |
| Location | No | No location is collected. The IP address is seen during a request, as with any request, and is not stored by our code. For rate limits, a salted code of the truncated IP is kept in server memory for the day, then discarded. Per-install request counters are also kept in server memory only and cleared at 00:00 UTC. |
| Web history | No | Runs only on the two portal pages above. |
| User activity | Owner decision (see note) | Daily totals count runs, rows filled in, corrections and Submit clicks, with no identifier. |
| **Website content** | **Yes** | The content script reads the invoice rows and VAT lines shown on the portal page. |

> **Note, PII (owner decision):** some merchant NIFs belong to sole traders and are personal data of those merchants (not of the user). The privacy policy says so. Google's category is about the user's PII, so "No" is defensible; tick it if you prefer to over-disclose.
>
> **Note, user activity (owner decision):** the daily totals are aggregate counts of clicks and rows with no identifier, sent once a day and switchable off. Recommended: tick "User activity" to avoid a mismatch finding, since the policy describes counting Submit clicks.

## Limited Use certifications

Tick all three:

- [x] I do not sell or transfer user data to third parties, outside of the approved use cases.
- [x] I do not use or transfer user data for purposes that are unrelated to my item's single purpose.
- [x] I do not use or transfer user data to determine creditworthiness or for lending purposes.

Why they hold: data goes only to the proxy, its database, OpenRouter/TypeSafe (Jev) and nif.pt, each needed to pick the category. Nothing is sold, shared for ads or used for anything other than sorting the user's invoices.

## Privacy policy URL

> `{{PRIVACY_URL}}`

Recommended: `https://efatura-rescue.fly.dev/privacidade.html` (Portuguese, links to `/en/privacy.html`). TODO-VERIFY: final domain, and that `site/Dockerfile` copies `privacidade.html` and `en/` (it currently copies only `index.html` and `demo-thumb.webp`).

> The policy pages contain yellow TODO-VERIFY notes and `{{...}}` placeholders. Resolve and remove them before you paste the URL into the dashboard; a reviewer reads the live page.
