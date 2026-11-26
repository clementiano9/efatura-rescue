# Architecture

e-Fatura Rescue is a Chrome extension that runs on the portal's "resolver pendências" page. It works out the IRS category for each pending invoice, presses the category button when it's confident, and leaves the Submeter button to the user.

## Components

```mermaid
flowchart LR
  subgraph Browser["User's Chrome (logged into e-Fatura)"]
    Page["Resolve page<br/>#listaPendencias"]
    CS["content.js<br/>reads rows, clicks buttons,<br/>in-page panel"]
    BG["background.js<br/>service worker"]
    Logic["lib/logic.js<br/>categories, CAE table,<br/>Jev request, gate, deduction rules"]
    Store[("chrome.storage<br/>keys, Jev cache,<br/>NIF cache, NIF queue")]
  end
  Portal["Portal detail page<br/>detalheDocumentoAdquirente.action"]
  NIF["nif.pt API<br/>main CAE + activity"]
  Jev["Jev (TypeSafe System One)<br/>via OpenRouter"]

  Page <--> CS
  CS -- "fetch with the user's session" --> Portal
  CS -- "decide / status" --> BG
  BG -- "nif-updated" --> CS
  CS -.uses.-> Logic
  BG -.uses.-> Logic
  BG <--> Store
  BG -- "1 lookup per new merchant,<br/>max 10 an hour (free key)" --> NIF
  BG -- "POST /v1/systemone" --> Jev
```

| Part | Job |
|---|---|
| `content.js` | Runs inside the portal page. Reads each invoice row, fetches its VAT lines, shows the panel, and clicks the category buttons. |
| `background.js` | Holds the API keys and makes every outside call (nif.pt and Jev). Caches the answers so repeat invoices cost nothing. |
| `lib/logic.js` | Shared, pure code: the 16 categories and their option sentences, the CAE table, how the Jev request is built and read, the 0.8 gate, and the 2025 deduction rules. |
| `demo/` | A bun server with a copy of the resolve page (`fixture.ts`) for the stage demo, plus `eval.ts` to measure Jev on the sample invoices. |

## How one invoice is sorted

```mermaid
sequenceDiagram
  actor U as User
  participant CS as content.js
  participant P as Portal
  participant BG as background.js
  participant X as key proxy
  participant N as nif.pt
  participant J as Jev

  U->>CS: Sort pending invoices
  CS->>P: switch list to 50 rows
  loop each row tr#documento_<id>
    CS->>P: GET detail page (user's session)
    P-->>CS: dadosLinhasDocumento (VAT lines)
    CS->>BG: decide(invoice)
    BG->>X: decide (merchant NIF, VAT mix)
    X->>X: NIF cached?
    alt new merchant
      X->>N: lookup (inline with a paid plan, else queued)
      N-->>X: main CAE + activity
    end
    X->>J: state + one "category" choice over 16 options
    J-->>X: choice, probabilities, confidence
    X-->>BG: decision
    BG-->>CS: decision
    alt confidence > 0.8
      CS->>P: click button[value=code] (only if its label matches)
      P-->>CS: same-sector pop-up? answer "Só esta"
    else
      CS->>CS: mark row amber, show best guess + runner-up
    end
  end
  CS->>BG: re-ask amber rows with the merchant's settled invoices
  U->>P: check amber rows, press Submeter
```

The diagram shows the default, through the key proxy. With keys entered in the options page, `background.js` calls nif.pt and Jev itself.

## The decision

```mermaid
flowchart TD
  A["Invoice: merchant NIF,<br/>VAT-rate mix as proportions"] --> B["Add merchant activity<br/>(nif.pt CAE + description)"]
  B --> C["Jev picks 1 of 16 categories<br/>each option is a full sentence"]
  C --> D{"Confidence > 0.8?"}
  D -- yes --> E["Green: button pressed"]
  D -- no --> F["Re-ask with this merchant's<br/>other settled invoices"]
  F --> G{"Confidence > 0.8?"}
  G -- yes --> E
  G -- no --> H["Amber: user picks<br/>(Use … button offers the best guess)"]
  E --> I["Deduction total in €<br/>(2025 IRS rates and caps)"]
  H --> I
```

- **Jev writes no text.** The option sentence it picked is the reason shown to the user.
- **The date is left out of the Jev request**, so a repeat invoice (the same monthly pass) hits the cache.
- **Confident rows are never re-asked.** The same shop can sell a meal and a loaf of bread.

## Safety rules
- **Never presses Submeter.** The user submits.
- **Fails closed:** a button is clicked only if its label matches the expected category.
- **The user's own pick always wins.** A row the user already set is skipped.
- **Clicks run one at a time** so each same-sector pop-up is answered "Só esta" (`#oneBtn`). It never presses "Todas" (`#allBtn`), and a pop-up the user opens is left for the user.
- **No invoice data leaves the browser** except `buildPayload`'s output: the merchant NIF, the VAT-rate mix as proportions, an exempt flag and category counts (see the contract below).

## Limits
- The portal lists only the 50 most recent pending invoices, so a larger backlog takes several passes.
- nif.pt's free key allows 10 lookups an hour. New merchants queue, and their amber rows are re-decided when the lookup arrives. With a paid plan (`NIFPT_PAID`) the proxy looks a new merchant up while the request waits (2.5 s), and the queue only catches slow or refused lookups.
- Books, arts and museums (C13–C15) add €0 to the total until their deduction rates are confirmed.

## Proxy API contract (v1, built in `proxy/`)

The key proxy sits between the extension and OpenRouter (Jev) and nif.pt, so users need no keys. It runs on Fly.io (region `cdg`, a `*.fly.dev` address) and stores its state in Supabase Postgres (EU region). It holds the OpenRouter and nif.pt keys. It keeps no request logs (its only logs are a startup line, fatal errors, a nif.pt credit balance at most once an hour, a fixed reason when a nif.pt lookup fails, and one line when the nif.pt circuit breaker opens; never a NIF, IP or body), has no accounts, and accepts requests only from the extension's `chrome-extension://<id>` origin.

**Headers** on `/v1/decide`: `X-Install-Id`, a random UUID made at install time, and `X-Install-Pass`, the signed pass from `/v1/register` (optional; see below). `/v1/register` takes `X-Install-Id` too. The proxy uses the install ID only for per-install caps and never stores it in raw form. It stores nothing per install, not even the pass.

**Abuse controls** (design in `proxy/ABUSE_PLAN.md`). Once per install, the extension solves a small proof of work in the background and gets a pass `since.HMAC(PASS_SECRET, installId|since)`, where `since` is the registration day. The proxy sorts each `/v1/decide` caller into a tier:
- **anon** (no pass): cache hits and merchants already in the cache only. A miss spends nothing and queues nothing.
- **new** (pass younger than `KNOWN_AFTER_DAYS`, 3): spends only from the open pool (40% of the daily spend cap) and adds to the new nif.pt lane (50 slots).
- **known** (older pass): spends from the known pool (60%) first, then from the open pool; adds to the known lane (150 slots), which the nif.pt pump serves first and which keeps 70% of the daily nif.pt calls.

Each tier also has per-install and per-network caps on uncached Jev calls and on NIFs added to the queue. A *network bucket* is `HMAC(salt, Fly-Client-IP truncated to IPv4 /24 or IPv6 /48)`. The salt is random per process and per UTC day, and the bucket codes and their counters live only in memory (cleared at 00:00 UTC). A missing `Fly-Client-IP` goes to one shared `unknown` bucket. Callers without a valid pass, bad passes and `/v1/events` use a separate table with a small allowance (`ANON_REQS_PER_BUCKET_DAY`), so they cannot use up the counters of real installs. Registrations with a verified proof of work have their own counter (`REG_ATTEMPTS_PER_BUCKET`, 20 a day). `/v1/challenge` is stateless and creates no entry. Each table holds at most 50,000 networks (a barely-used entry from a random sample makes room; if the sample is all busy, 1,024 shared overflow entries), and a timer clears them at 00:00 UTC. A restart resets the counters, so the app must run as exactly one machine that is never auto-stopped.

### `POST /v1/decide`
Request (built by `buildPayload` in `lib/logic.js`; checked by `checkPayload`). Max 1 KB.
```json
{ "v": 1, "nif": "596030827", "vatShares": { "23": 1 }, "exempt": false, "history": { "C11": 1 } }
```
| Field | Rule |
|---|---|
| `v` | `1` |
| `nif` | The merchant's NIF, 9 digits. Never the taxpayer's NIF. |
| `vatShares` | VAT rate (`"0"` = exempt) → share of the taxable base, 2 decimals, sums to 1. `null` when the VAT lines couldn't be read. |
| `exempt` | `true` if any line is VAT-exempt. |
| `history` | Category code → count of this merchant's invoices already settled in this run (1–50). `{}` on a first ask. |

Any other field, at any level, gets `400 bad_request`. No amounts, dates, invoice IDs, names or the taxpayer's NIF are accepted.

The proxy adds the merchant context from its nif.pt cache (`{ name, caes, activity }`), builds the Jev request with `jevRequest(payload, merchant, ALL_CODES)`, and returns:
```json
{ "code": "C11", "confidence": 0.93, "probabilities": { "C11": 0.93, "C99": 0.05 }, "action": "auto", "caes": ["93130"], "caeKnown": true, "cached": false, "flags": { … } }
```
- **New merchant:** the proxy queues the nif.pt lookup (within nif.pt's limits) and answers at once with `caeKnown: false`, `retryAfter` (seconds), `code: "C99"` as a placeholder, `confidence: 0`, `action: "ask"` and `caes: []`. It makes no Jev call, so a merchant without CAE is never auto-filled and costs nothing. The client leaves the row amber and re-asks after `retryAfter`. In paid mode (`NIFPT_PAID`) the proxy first looks the merchant up while the request waits, up to `NIFPT_INLINE_MS` (2.5 s). If nif.pt answers in time the response is the normal one with `caeKnown: true`; if not, the call carries on in the background and the answer above is sent, so the client's retry finds the merchant cached. A merchant whose NIF fails the mod-11 check is never sent to nif.pt; it is answered as `caeKnown: true` with `caes: []`.
- **Gate and guard:** the proxy already applies `readAnswer` (0.8 gate) and `guardAnswer`, and returns the result as `action` (`"auto"` or `"ask"`; `guarded: true` when the amount guard changed it). `caes` is the merchant's CAE list so a client that re-runs `guardAnswer` gets the same result. When `flags.autofill` is `false` the proxy always returns `"ask"`. The client clicks only when `action` is `"auto"` (or its own gate and guard say so) and `flags.autofill` is `true`.

- **Limited:** when a pool, an install cap, a network cap or the queue is used up, the proxy answers `200` with `action: "ask"`, `code: "C99"`, `confidence: 0`, `caes` (the merchant's, or `[]`), `caeKnown`, and `limited`: `"pass"` (anon caller, cache miss), `"budget"` (both spend pools empty), `"install"` or `"network"` (per-install or per-network cap), `"queue"` (nif.pt lane full). It is always sent with `action: "ask"`. The client turns that row amber with its own message (`error_limited_*`) and goes on with the next row. Cache hits for other rows still work. The proxy no longer sends `global_cap` on `/v1/decide`.

### `GET /v1/challenge`
`{ "v": 1, "challenge": "…", "bits": 20, "exp": 1793000000 }`. `challenge` is `b64url(random16 ‖ exp:u32 ‖ bits:u8)` followed by `b64url(HMAC(bootKey, those 21 bytes))`: fixed width (71 characters), so its fields cannot be spliced. `bootKey` is random per process, so challenges from before a restart fail. `exp` is in seconds since the epoch (`CHALLENGE_TTL_S`, 600). `bits` starts at `POW_BITS` (20) and rises by 1 for every 100 registrations that day, up to `POW_BITS_MAX` (22, about what an ordinary device solves in the client's 30 s time box), which it reaches at once after `REG_GLOBAL_DAY` (300). A range (IPv4 /16, IPv6 /40) with 60 registrations that day is asked for 2 more bits, still capped at 22. The challenge is stateless but its `bits` depend on the caller's range. The client solves for the `bits` in the challenge, refuses more than 22, and asks once more with a fresh challenge after `bad_pow`. A challenge issued more than one level below the current one is refused.

### `POST /v1/register`
Header `X-Install-Id`. Body `{ "v": 1, "challenge": "…", "nonce": "…" }` (max 512 bytes; `nonce` is 1–32 letters or digits). The proof: `SHA-256(challenge ":" installId ":" nonce)` must start with at least `bits` zero bits (`installId` lowercase). Answer `{ "pass": "2026-10-27.<b64url mac>", "since": "2026-10-27", "flags": { … } }`. A challenge works once. A pass is valid for `PASS_MAX_AGE_DAYS` (365) and only for the install ID it was made for.

### `GET /v1/flags`
`{ "decide": true, "autofill": true, "message": null }`. Booleans plus one optional message (`{ "pt": "…", "en": "…" }`), never selectors or code. `autofill: false` means the client clicks nothing and every row goes amber; `decide: false` means the proxy makes no Jev calls. The same `flags` object is in every `/v1/decide` response and error body, so the client needs no extra call per run.

### `POST /v1/events`
Daily totals, sent once a day with no install ID and no other header that identifies the install:
```json
{ "v": 1, "day": "2026-10-26", "counts": { "runs_started": 1, "rows_shown": 50, "rows_filled": 49, "rows_answered": 1, "rows_corrected": 0, "second_pass": 0, "submit_clicks": 1 } }
```
Max 2 KB, and at most `EVENTS_PER_BUCKET` (20) calls per network bucket per day (`429 rate_limited`). `v` must be `1`; `day` is a `YYYY-MM-DD` date from 14 days ago to tomorrow (UTC); `counts` may hold any of the keys below plus the season-pass additions after the table, each an integer from 0 to 1,000 (the original nine keys give one network bucket at most 9 × 1,000 × 20 = 180,000 a day). Any other key or top-level field, a nested object, a non-integer or a day outside the range gets `400 bad_request`. The proxy reads no `X-Install-Id`, stores nothing per request, and only adds the counts to that day's totals (`event_totals`). Answer: `{ "ok": true, "flags": { … } }`.

| Key | Meaning |
|---|---|
| `runs_started` | Runs begun |
| `rows_shown` | Pending rows shown at the end of runs |
| `rows_filled` | Rows filled in automatically |
| `rows_answered` | Rows the user answered by hand |
| `rows_corrected` | Filled rows the user changed before submitting |
| `second_pass` | Runs begun with an earlier backlog over 50 |
| `submit_clicks` | Submit clicks after a run |
| `installs`, `uninstalls` | Optional. The client does not send them today; the Web Store dashboard is the source |

Tracking additions for the season pass (all integers, same limits; still no identifier). Added to `counts`: `portal_opened`, `runs_completed`, `free_limit_reached`, `paywall_shown`, `checkout_clicked`, `unlocked`, `recovery_requested`, `rows_review`, `usar_clicks`, `pagecheck_failures`, `proxy_errors`, `proxy_limited`, `pending_le20`, `pending_21_50`, `pending_51plus`, `would_pay_yes`, `would_pay_no`, `returned_60d_yes`, `returned_60d_no`, `season_runs_1`, `season_runs_2_3`, `season_runs_4plus`. Two maps are also allowed: `corrected_to` (category code → count) and `limited_by` (reason `[a-z_]{1,32}`, at most 10 keys → count). Revenue is not sent by the extension: the proxy writes `paid`, `recovery_succeeded`, `sales_cents`, `refunds` and `chargebacks` per day to `pay_daily` from Stripe events.

The totals are unauthenticated, so anyone with the extension origin can inflate them. Treat them as indicative.

### Season pass (paid unlock, behind `flags.pay`)
The first `freeAuto` (25) auto-fills of each season are free, counted per invoice in the extension. After that, rows show the best guess and "Usar". `price` (3.99) and `season` ("2027") come from the flags. The pass is a single season, one payment, 3 activations.

```mermaid
sequenceDiagram
  participant E as Extension
  participant P as Proxy
  participant S as Stripe
  E->>E: make random code (80 bits)
  E->>P: POST /v1/checkout {code, lang}
  P->>S: create Checkout session (card, MB WAY)
  P-->>E: {url}
  E->>S: user pays (new tab)
  S->>P: POST /v1/stripe/webhook (signed)
  P->>P: mark sha256(code) paid, or revoked on refund/dispute
  E->>P: GET /v1/unlock?code= (polls)
  P-->>E: {status: paid, token}, {status: open} or {status: pending}
  E->>P: POST /v1/decide {…, paid: token}
```

- **Code and token:** the proxy stores only `sha256(code)` in `unlocks` (season, activations, Stripe session ID, status, payment time). No email, no install ID. The token is `p1.<payload>.<HMAC>`; the extension checks only its season. A valid token uses its own budget pool (`PAID_POOL_EUR`) and is never refused by the free daily cap. Without one, the proxy returns `autoAllowed: false` after 40 decides per install pass per day.
- **Webhook:** signature checked (5-minute tolerance). `checkout.session.completed` with a paid session marks paid. `charge.refunded` and `charge.dispute.created` revoke.
- **Recovery:** `POST /v1/recover {email, lang}` always answers `{ok: true}`. If Stripe has a paid session for that email this season, Resend mails the code. The email is never stored.
- **Daily sales email:** Resend sends the owner yesterday's `pay_daily` row and the paid sessions (amount, method, session ID, buyer email read from Stripe at send time) so invoices can be issued on the Portal das Finanças.
- **Code in Stripe:** the raw code is stored in the Checkout session metadata, which is how `/v1/recover` finds it. We keep only the hash.
- **Retention:** unpaid `unlocks` rows are deleted 30 days after creation. Paid and revoked rows are deleted 12 months after the season ends (season 2027: 1 Jan 2029). `pay_daily` holds counts only and is kept.
- **Processors:** Stripe (payment, email, recovery lookup) and Resend (recovery and sales emails). Neither adds a table; `unlocks` and `pay_daily` are the only new ones.
- **Site pages:** `obrigado.html` (the Stripe success page; `?lang=en` goes to `/en/thanks.html`), `termos.html`, `faq.html` and their `en/` versions.

### Errors
Body: `{ "error": "<code>", "message": "…", "flags": { … } }`. Every error turns the row amber; the client never clicks after a failed call.
| Status | `error` | When |
|---|---|---|
| 400 | `bad_request` | Unknown field, bad type, body too large, missing or invalid `X-Install-Id` on `/v1/decide` and `/v1/register` |
| 400 | `bad_pow` | `/v1/register`: the challenge is altered, expired or from before a restart, or the proof does not reach `bits` |
| 401 | `bad_pass` | `X-Install-Pass` is forged, made for another install ID, dated in the future or older than `PASS_MAX_AGE_DAYS`. The client drops the pass, registers again once and asks without it |
| 403 | `forbidden_origin` | `Origin` is not `chrome-extension://<allowed id>`. `GET /v1/flags` also accepts a missing `Origin` |
| 409 | `spent` | `/v1/register`: this challenge was already used |
| 429 | `install_cap` | This install passed about 300 decisions today. `Retry-After` points to 00:00 UTC |
| 429 | `rate_limited` | The network bucket is over its rate (5 a second, burst 40) or its daily request count. Short `Retry-After`. The client does not stop for it |
| 429 | `register_cap` | `/v1/register`: too many registrations today from this bucket (3). There is no global or per-range refusal: a busy day or a busy range only raises the proof-of-work level (up to 22 bits). `Retry-After` is honoured by the client (kept between 10 minutes and 6 hours) |
| 503 | `upstream` | OpenRouter/Jev failed, timed out or sent an unusable answer; or the database failed; or any unexpected error. Nothing is cached |
| 503 | `disabled` | Off switch: `flags.decide` is `false` |

### Caching and counters
- **Jev answers** are cached by SHA-256 of the Jev request body, which is built only from the payload and the merchant context. The key has no install ID, so every user with the same merchant and VAT mix shares one entry. Cache hits cost nothing, but they still count toward the install cap.
- **Install cap counters** are keyed by `HMAC-SHA256(installId, salt)`. The salt is random, changes at 00:00 UTC, and is deleted with the day's counters, so counters from different days can't be linked.
- **nif.pt** is looked up once per merchant for all users and kept until the merchant's record changes. The queue has a known lane and a new lane; a NIF in the new lane moves to the known lane when a known install asks for it. Anon callers never add to the queue. In paid mode one lookup per NIF runs at a time (other requests for it wait for the same call), at most `NIFPT_CONCURRENCY` calls run at once, and after `NIFPT_BREAKER_FAILURES` failed nif.pt lookups in a row nif.pt is left alone for `NIFPT_BREAKER_MINUTES`, then one probe call decides whether to resume. `retryAfter` covers the failed row's 5-minute retry and the breaker pause.
- **Network buckets and per-install miss counters** are in process memory only and are cleared at 00:00 UTC. Nothing about them is written to the database.

### Supabase tables this implies
`merchants` (nif.pt cache by merchant NIF), `nif_queue` (pending lookups with a `lane` of `known` or `new`, retried every 5 minutes up to 3 times), `nif_calls` (timestamps of nif.pt calls, for the 1/minute, 10/hour and 100/day limits, or the paid hour and day caps), `jev_cache` (request hash → answers), `install_usage` (day, HMAC, count; rows deleted after the day), `daily_salt`, `daily_spend` (day, `pool` of `open` or `known`, calls, cost, for the spend caps), `flags` (one row), `event_totals` (day, metric, count), `unlocks` (hashed code, season, activations, Stripe session ID, status, paid time) and `pay_daily` (day, sales and refund totals). No table holds an install ID, a request body, an email or an IP address.
