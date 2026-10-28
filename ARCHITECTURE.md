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
  BG -- "1 lookup per new merchant,<br/>max 10 an hour" --> NIF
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
  participant N as nif.pt
  participant J as Jev

  U->>CS: Sort pending invoices
  CS->>P: switch list to 50 rows
  loop each row tr#documento_<id>
    CS->>P: GET detail page (user's session)
    P-->>CS: dadosLinhasDocumento (VAT lines)
    CS->>BG: decide(invoice)
    BG->>BG: NIF cached?
    alt new merchant
      BG->>N: lookup (queued if over the hourly limit)
      N-->>BG: main CAE + activity
    end
    BG->>J: state + one "category" choice over 16 options
    J-->>BG: choice, probabilities, confidence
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
- nif.pt's free key allows 10 lookups an hour. New merchants queue, and their amber rows are re-decided when the lookup arrives.
- Books, arts and museums (C13–C15) add €0 to the total until their deduction rates are confirmed.

## Proxy API contract (v1, built in `proxy/`)

The key proxy sits between the extension and OpenRouter (Jev) and nif.pt, so users need no keys. It runs on Fly.io (region `cdg`, a `*.fly.dev` address) and stores its state in Supabase Postgres (EU region). It holds the OpenRouter and nif.pt keys. It keeps no request logs, has no accounts, and accepts requests only from the extension's `chrome-extension://<id>` origin.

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
- **New merchant:** the proxy queues the nif.pt lookup (within nif.pt's limits) and answers at once with `caeKnown: false`, `retryAfter` (seconds), `code: "C99"` as a placeholder, `confidence: 0`, `action: "ask"` and `caes: []`. It makes no Jev call, so a merchant without CAE is never auto-filled and costs nothing. The client leaves the row amber and re-asks after `retryAfter`. A merchant whose NIF fails the mod-11 check is never sent to nif.pt; it is answered as `caeKnown: true` with `caes: []`.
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
Max 2 KB, and at most `EVENTS_PER_BUCKET` (20) calls per network bucket per day (`429 rate_limited`). `v` must be `1`; `day` is a `YYYY-MM-DD` date from 14 days ago to tomorrow (UTC); `counts` may hold any of these nine keys, each an integer from 0 to 1,000 (so one network bucket adds at most 9 × 1,000 × 20 = 180,000 a day). Any other key or top-level field, a nested object, a non-integer or a day outside the range gets `400 bad_request`. The proxy reads no `X-Install-Id`, stores nothing per request, and only adds the counts to that day's totals (`event_totals`). Answer: `{ "ok": true, "flags": { … } }`.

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

The totals are unauthenticated, so anyone with the extension origin can inflate them. Treat them as indicative.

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
- **nif.pt** is looked up once per merchant for all users and kept until the merchant's record changes. The queue has a known lane and a new lane; a NIF in the new lane moves to the known lane when a known install asks for it. Anon callers never add to the queue.
- **Network buckets and per-install miss counters** are in process memory only and are cleared at 00:00 UTC. Nothing about them is written to the database.

### Supabase tables this implies
`merchants` (nif.pt cache by merchant NIF), `nif_queue` (pending lookups with a `lane` of `known` or `new`, retried every 5 minutes up to 3 times), `nif_calls` (timestamps of nif.pt calls, for the 1/minute, 10/hour and 100/day limits), `jev_cache` (request hash → answers), `install_usage` (day, HMAC, count; rows deleted after the day), `daily_salt`, `daily_spend` (day, `pool` of `open` or `known`, calls, cost, for the spend caps), `flags` (one row), `event_totals` (day, metric, count). No table holds an install ID, a request body or an IP address.
