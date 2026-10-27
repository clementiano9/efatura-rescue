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

**Header** on `/v1/decide` only: `X-Install-Id`, a random UUID made at install time. The proxy uses it only for the per-install cap and never stores it in raw form.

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

### `GET /v1/flags`
`{ "decide": true, "autofill": true, "message": null }`. Booleans plus one optional message (`{ "pt": "…", "en": "…" }`), never selectors or code. `autofill: false` means the client clicks nothing and every row goes amber; `decide: false` means the proxy makes no Jev calls. The same `flags` object is in every `/v1/decide` response and error body, so the client needs no extra call per run.

### `POST /v1/events`
Daily totals, sent once a day with no install ID and no other header that identifies the install:
```json
{ "v": 1, "day": "2026-10-26", "counts": { "runs_started": 1, "rows_shown": 50, "rows_filled": 49, "rows_answered": 1, "rows_corrected": 0, "second_pass": 0, "submit_clicks": 1 } }
```
Max 2 KB. `v` must be `1`; `day` is a `YYYY-MM-DD` date from 14 days ago to tomorrow (UTC); `counts` may hold any of these nine keys, each an integer from 0 to 10,000. Any other key or top-level field, a nested object, a non-integer or a day outside the range gets `400 bad_request`. The proxy reads no `X-Install-Id`, stores nothing per request, and only adds the counts to that day's totals (`event_totals`). Answer: `{ "ok": true, "flags": { … } }`.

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
| 400 | `bad_request` | Unknown field, bad type, body too large, missing or invalid `X-Install-Id` on `/v1/decide` |
| 403 | `forbidden_origin` | `Origin` is not `chrome-extension://<allowed id>`. `GET /v1/flags` also accepts a missing `Origin` |
| 429 | `install_cap` | This install passed about 300 decisions today. `Retry-After` points to 00:00 UTC |
| 429 | `global_cap` | The daily spend cap for all users is reached |
| 503 | `upstream` | OpenRouter/Jev failed, timed out or sent an unusable answer; or the database failed; or any unexpected error. Nothing is cached |
| 503 | `disabled` | Off switch: `flags.decide` is `false` |

### Caching and counters
- **Jev answers** are cached by SHA-256 of the Jev request body, which is built only from the payload and the merchant context. The key has no install ID, so every user with the same merchant and VAT mix shares one entry. Cache hits cost nothing, but they still count toward the install cap.
- **Install cap counters** are keyed by `HMAC-SHA256(installId, salt)`. The salt is random, changes at 00:00 UTC, and is deleted with the day's counters, so counters from different days can't be linked.
- **nif.pt** is looked up once per merchant for all users and kept until the merchant's record changes.

### Supabase tables this implies
`merchants` (nif.pt cache by merchant NIF), `nif_queue` (pending lookups, retried every 5 minutes up to 3 times), `nif_calls` (timestamps of nif.pt calls, for the 1/minute, 10/hour and 100/day limits), `jev_cache` (request hash → answers), `install_usage` (day, HMAC, count; rows deleted after the day), `daily_salt`, `daily_spend` (day, calls, cost, for the global cap), `flags` (one row), `event_totals` (day, metric, count). No table holds an install ID, a request body or an IP address.
