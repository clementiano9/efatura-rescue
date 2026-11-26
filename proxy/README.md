# e-Fatura Rescue key proxy

Bun + TypeScript. Holds the OpenRouter (Jev) and nif.pt keys so users need none. Contract: "Proxy API contract" in `../ARCHITECTURE.md`. It prints nothing per request: no access logs, IPs or bodies. Besides a startup line and fatal errors it logs one nif.pt credit-balance line at most once an hour and a fixed failure reason when a nif.pt lookup fails (`http <status>`, `refused`, `needs key`, `timeout`, `network`, `bad reply`, `storage error`), plus one line when the nif.pt circuit breaker opens. No NIF, IP, request body or nif.pt message is ever logged.

## Environment

| Variable | Default | Meaning |
|---|---|---|
| `DATABASE_URL` | required | Supabase **session pooler** URL (port 5432), with `?sslmode=require` |
| `OPENROUTER_KEY` | required | Jev via OpenRouter `/v1/systemone` |
| `ALLOWED_EXTENSION_ID` | required | 32-letter extension ID; comma-separate several (unpacked dev ID and Web Store ID differ). Only `chrome-extension://<id>` origins are served |
| `NIFPT_KEY` | none | nif.pt key. Without it merchants stay queued and rows stay amber. Required while `NIFPT_PAID` is on: the server refuses to start without it |
| `INSTALL_DAILY_CAP` | 300 | Decisions per install per UTC day |
| `DAILY_SPEND_EUR` | 5 | Global daily Jev spend cap |
| `JEV_CALL_COST_EUR` | 0.01 | Assumed cost of one uncached Jev call. Set it from real OpenRouter usage |
| `DISABLED` | off | `1` switches `decide` and `autofill` off, overriding the `flags` table |
| `NIFPT_GAP_SECONDS` / `NIFPT_PER_HOUR` / `NIFPT_PER_DAY` | 60 / 10 / 100 | nif.pt limits |
| `NIF_QUEUE_KNOWN` / `NIF_QUEUE_NEW` | 150 / 50 | Largest nif.pt queue per lane. Known installs add to the known lane, new installs to the new lane |
| `JEV_BASE_URL`, `JEV_TIMEOUT_MS`, `NIFPT_BASE_URL`, `PORT` | OpenRouter, 15000, nif.pt, 8080 | Overrides. The extension gives up after 20 s, so the Jev timeout plus `NIFPT_INLINE_MS` must stay under that |
| `NIFPT_PAID` | false | `true` for a paid nif.pt plan. `/v1/decide` looks a new merchant up inline and waits up to `NIFPT_INLINE_MS`; the call is never aborted, so a slow one finishes in the background and the client's retry finds the merchant cached. The queue stays the fallback. The 1-minute gap is dropped and the paid hour and day caps replace `NIFPT_PER_HOUR` / `NIFPT_PER_DAY`. Unset: nothing changes |
| `NIFPT_INLINE_MS` | 2500 | Paid mode: how long a decide waits for its nif.pt lookup |
| `NIFPT_PAID_PER_HOUR` / `NIFPT_PAID_PER_DAY` | 300 / 1000 | Paid mode: nif.pt calls per hour and day, shared by inline lookups and the pump |
| `NIFPT_CONCURRENCY` | 4 | Paid mode: nif.pt calls in flight at once. When all are busy, a merchant goes to the queue |
| `NIFPT_BREAKER_FAILURES` / `NIFPT_BREAKER_MINUTES` | 5 / 15 | Paid mode: after this many failed nif.pt lookups in a row (storage errors do not count), no nif.pt calls (inline or pump) for this many minutes (at most 25, because the extension stops waiting after 30 minutes). It logs once when it opens. After the pause one probe call goes out: success closes the breaker, failure opens it again. The pump keeps one call slot free for inline lookups |

Abuse controls (design in `ABUSE_PLAN.md`). Defaults are also in `fly.toml`, except the secret.

| Variable | Default | Meaning |
|---|---|---|
| `PASS_SECRET` | **required** | Secret (16+ characters) that signs install passes. The server refuses to start without it while `REQUIRE_PASS` is on. `fly secrets set -c proxy/fly.toml PASS_SECRET=$(openssl rand -hex 32)`. Changing it makes every pass invalid; clients register again once |
| `REQUIRE_PASS` | true | `false` treats a missing pass as a new install instead of anonymous. A bad pass is still `401` |
| `POW_BITS` / `POW_BITS_MAX` / `POW_STEP_REGS` | 20 / 22 / 100 | Proof-of-work difficulty (leading zero bits of SHA-256; each +1 doubles the work). The difficulty rises by 1 bit for every `POW_STEP_REGS` registrations that day, up to `POW_BITS_MAX` (22 is about the most an ordinary device solves inside the extension's 30 s time box; the config and the extension both refuse more). The client reads `bits` from the challenge, and a challenge up to one level behind is still accepted |
| `CHALLENGE_TTL_S` | 600 | How long a challenge lives |
| `PASS_MAX_AGE_DAYS` / `KNOWN_AFTER_DAYS` | 365 / 3 | A pass older than the first is refused. A pass at least `KNOWN_AFTER_DAYS` old makes a *known* install; younger is *new* |
| `KNOWN_POOL_SHARE` | 0.6 | Share of `DAILY_SPEND_EUR` reserved for known installs. New installs draw only from the rest (the open pool); known installs draw from their pool first, then the open one |
| `MISSES_NEW_INSTALL` / `MISSES_KNOWN_INSTALL` / `MISSES_PER_BUCKET` | 40 / 120 / 100 | Uncached Jev calls per day for one install and for one network bucket |
| `NIF_ENQ_NEW_INSTALL` / `NIF_ENQ_KNOWN_INSTALL` / `NIF_ENQ_PER_BUCKET` | 10 / 30 / 30 | New NIFs one install or bucket can add to the nif.pt queue per day |
| `NIF_KNOWN_SHARE` | 0.7 | Share of the daily nif.pt calls kept for the known lane. The pump serves the known lane first |
| `REQS_PER_BUCKET_DAY` / `RATE_PER_BUCKET` / `RATE_BURST` | 1500 / 5 / 40 | Requests per bucket per day, and the token bucket (per second, burst). Over the limit: `429 rate_limited` |
| `REG_PER_BUCKET` | 3 | Registrations per network bucket per day. Over: `429 register_cap` |
| `REG_PER_RANGE` | 60 | Registrations per wider range (IPv4 /16, IPv6 /40) per day. Soft: past it, that range is asked for 2 more bits (still capped at `POW_BITS_MAX`), never refused |
| `REG_ATTEMPTS_PER_BUCKET` | 20 | Registration attempts per bucket per day, counted only after the proof of work verifies, on a counter apart from the anon allowance. Over: `429 rate_limited` |
| `REG_GLOBAL_DAY` | 300 | Soft cap. Registration is never refused for being busy; once this many registrations have happened today, the proof of work goes to `POW_BITS_MAX` |
| `ANON_REQS_PER_BUCKET_DAY` | 300 | Allowance for callers without a valid pass, for `/v1/events` and for bad passes. They use a separate table, so they cannot use up the counters of real installs |
| `IPV4_PREFIX` / `IPV6_PREFIX` | 24 / 48 | Bits of the address that make a network bucket |
| `EVENTS_PER_BUCKET` | 20 | `/v1/events` calls per bucket per day. Each count is capped at 1,000 and one call at 10,000 in total, so one bucket adds at most 10,000 × 20 = 200,000 a day; a heavy user sends a few hundred |

The bucket is `HMAC(salt, truncated Fly-Client-IP)`. The salt is random per process and per UTC day, and neither the address, the prefix nor the code is written anywhere. A missing or unreadable `Fly-Client-IP` puts the caller in one shared `unknown` bucket, so its caps are hit fast. All bucket and per-install counters are in process memory; a restart resets them and invalidates open challenges (passes stay valid). A timer clears them at 00:00 UTC even when no request arrives. Each table holds at most 50,000 networks: when full, a barely-used entry from a random sample of 16 is dropped, and if the sample holds only busy entries a network falls into one of 1,024 shared overflow entries. `/v1/challenge` is stateless and creates no entry. Run exactly one machine (see Deploy).

Levers during an attack, from gentle to firm: raise `POW_BITS`, lower `REG_PER_BUCKET` / `REG_GLOBAL_DAY`, raise `KNOWN_AFTER_DAYS`, then `flags.decide`.

## Payments (tax-year pass)

Off until `FLAG_PAY=true`. While off, `/v1/checkout`, `/v1/unlock`, `/v1/recover` and `/v1/stripe/webhook` answer `503 pay_off`, `decide` ignores the `paid` field, and nothing else changes. Contract and plan: `../PAYMENTS_PLAN.md`. Defaults are in `fly.toml`, except the secrets.

| Variable | Default | Meaning |
|---|---|---|
| `FLAG_PAY` | false | Turns the routes on and puts `pay: true` in `flags`. With it on, the server refuses to start unless the six secrets below are set |
| `STRIPE_SECRET_KEY` / `STRIPE_WEBHOOK_SECRET` | **secret** | Stripe REST key (plain `fetch`, no SDK) and the signing secret of the webhook endpoint |
| `RESEND_API_KEY` / `MAIL_FROM` / `OWNER_EMAIL` | **secret** | Resend key, the sender (on the verified domain) and where the daily sales email goes |
| `PASS_TOKEN_SECRET` | **secret** | 16+ characters. Signs paid tokens. Changing it invalidates every token; users unlock again with their code |
| `PASS_PRICE_EUR` / `FREE_AUTO_PER_SEASON` / `PASS_SEASON` | 3.99 / 25 / 2027 | Price, free auto-fills per season (the extension counts them), and the season id |
| `FREE_AUTO_DAILY_BACKSTOP` | 40 | Without a paid token, an install's decides past this number in a UTC day carry `autoAllowed: false` |
| `PAID_POOL_EUR` | 2 | Daily Jev spend for paid tokens, apart from `DAILY_SPEND_EUR`. A paid token is also exempt from `INSTALL_DAILY_CAP` and the per-install miss cap |
| `SITE_URL` | https://efatura-rescue.fly.dev | Base of the success, cancel and terms links in Checkout |
| `CHECKOUT_PER_BUCKET` / `RECOVER_PER_BUCKET` / `UNLOCK_MISSES_PER_BUCKET` | 10 / 5 / 20 | Per network bucket per day: checkouts, recovery requests, and unlock calls for unknown codes. Over: `429 rate_limited` |

How it fits together:
- The extension makes the code; the server stores only `sha256(code)` in `unlocks`, with the season, the activation count (max 3), the Stripe session ID, the status and the payment time. The code itself and the buyer's email are held by Stripe (code in the session `metadata`), which is how `/v1/recover` finds and emails them. No email, code or install ID is stored here.
- The webhook is the only thing that marks a code paid: signature checked (HMAC-SHA256, 5 minute tolerance, timing-safe), repeats are harmless. A full refund or a dispute revokes the code; a partial refund does not.
- `GET /v1/unlock` asks Stripe about the code's session while the row is unpaid: `open` (checkout started, not finished) answers `{ status: "open" }`; `expired` answers `404 unknown`; `complete` with the webhook not yet processed answers `{ status: "pending" }`. A paid code answers `{ status: "paid", token }` and counts one activation (max 3).
- Retention (cleanup runs hourly): unpaid `unlocks` rows (`pending`, `failed`) are deleted 30 days after they were created; paid and revoked rows are deleted 12 months after the season ends, a season ending on 31 December of its year (season 2027 rows go on 1 January 2029). `pay_daily` holds only daily counts and is kept.
- `/v1/recover` answers `{ ok: true }` at once; the Stripe lookup and the email run afterwards, so timing does not tell a known address from an unknown one.
- Sales, refunds and chargebacks per day are in `pay_daily`. Each earlier UTC day with activity is emailed once to `OWNER_EMAIL` (a timer in `server.ts` runs every 10 minutes and looks back 3 days; the claim is stored, so a restart does not send twice). The email lists each paid session with the amount, method, Stripe session ID and buyer email, which is read from Stripe at send time and not stored.
- Events add the funnel counters and two maps, `corrected_to` (category code to count) and `limited_by` (reason to count, at most 10 reasons), either inside `counts` or beside it. They are stored as `corrected_to:C05` and `limited_by:budget` in `event_totals`.

Stripe and Resend setup (owner): see [STRIPE_SETUP.md](STRIPE_SETUP.md), from account activation to going live, with the restricted key permissions, the webhook events, the Fly secrets command and a test-mode checklist.

## Run locally

```sh
cd proxy
bun test                      # in-memory tests plus the SQL tests on PGlite (real Postgres in WASM)
bun run typecheck
DATABASE_URL=... bun run migrate
DATABASE_URL=... OPENROUTER_KEY=... NIFPT_KEY=... ALLOWED_EXTENSION_ID=<id> PASS_SECRET=$(openssl rand -hex 32) bun server.ts
```

## Off switch

```sql
update flags set decide = false, autofill = false, message = '{"pt":"Em manutenção.","en":"Down for maintenance."}';
```

Takes effect within about 10 seconds. `DISABLED=1` does the same without the database. `flags` holds two booleans and one message, never selectors.

## Deploy (owner runs these; nothing here has been run)

1. Supabase (EU region): copy the session pooler connection string. Run `DATABASE_URL=... bun run migrate` (or paste `migrations/001_init.sql`, then `002_abuse.sql`, then `003_pay.sql`, into the SQL editor). Run the migration before the new image: `002` adds `daily_spend.pool` and `nif_queue.lane`, `003` adds the `unlocks` and `pay_daily` tables and the `paid` spend pool, and the new code needs all of them. Row level security is on for every table with no policies; this server connects as `postgres`, which bypasses it, and Supabase's public API roles get nothing.
2. From the repo root (the image needs `extension/lib/logic.js`):
   ```sh
   fly apps create efatura-rescue-proxy
   fly secrets set -c proxy/fly.toml DATABASE_URL=... OPENROUTER_KEY=... NIFPT_KEY=... ALLOWED_EXTENSION_ID=<id> PASS_SECRET=$(openssl rand -hex 32)
   fly deploy . -c proxy/fly.toml
   fly scale count 1 -c proxy/fly.toml
   ```
   The build context and Dockerfile path are not verified; if `fly deploy` cannot find the Dockerfile, run it from `proxy/` as `fly deploy .. -c fly.toml --dockerfile proxy/Dockerfile`.
3. Check: `curl -H "Origin: chrome-extension://<id>" https://efatura-rescue-proxy.fly.dev/v1/flags`.
4. OpenRouter: turn on the setting that keeps your data out of model training and set a monthly credit limit on the key.
5. **Check that the Fly proxy overwrites `Fly-Client-IP`.** It cannot be tested locally, and the network buckets depend on it ([Fly docs](https://fly.io/docs/networking/request-headers/)). Send 45 requests in a row, each with a different forged `Fly-Client-IP`:
   ```sh
   for i in $(seq 1 45); do
     curl -s -o /dev/null -w "%{http_code} " -H "Origin: chrome-extension://<id>" -H "Fly-Client-IP: 10.$i.0.1" https://efatura-rescue-proxy.fly.dev/v1/challenge
   done
   ```
   Expect `429` after about 40 requests: Fly replaced the forged value, so all 45 came from your real address. If every call returns `200`, the forged value is trusted. Do not go live then, because anyone could pick a fresh bucket for each request.

Run exactly one machine: `fly scale count 1 -c proxy/fly.toml`. `fly.toml` sets `min_machines_running = 1` and `auto_stop_machines = "off"` for this reason. The network buckets, per-install counters and challenge keys are in process memory, so a stopped machine would reset every cap and invalidate open challenges, and a second machine would split the counters and make challenges from one machine fail on the other. The nif.pt limit, the nif.pt single-flight and circuit breaker, and the in-flight Jev de-duplication also assume a single process.
