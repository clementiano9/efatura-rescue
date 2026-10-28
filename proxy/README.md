# e-Fatura Rescue key proxy

Bun + TypeScript. Holds the OpenRouter (Jev) and nif.pt keys so users need none. Contract: "Proxy API contract" in `../ARCHITECTURE.md`. It prints nothing per request: no access logs, IPs or bodies. Only a startup line and fatal errors reach stdout/stderr.

## Environment

| Variable | Default | Meaning |
|---|---|---|
| `DATABASE_URL` | required | Supabase **session pooler** URL (port 5432), with `?sslmode=require` |
| `OPENROUTER_KEY` | required | Jev via OpenRouter `/v1/systemone` |
| `ALLOWED_EXTENSION_ID` | required | 32-letter extension ID; comma-separate several (unpacked dev ID and Web Store ID differ). Only `chrome-extension://<id>` origins are served |
| `NIFPT_KEY` | none | nif.pt key. Without it merchants stay queued and rows stay amber |
| `INSTALL_DAILY_CAP` | 300 | Decisions per install per UTC day |
| `DAILY_SPEND_EUR` | 5 | Global daily Jev spend cap |
| `JEV_CALL_COST_EUR` | 0.01 | Assumed cost of one uncached Jev call. Set it from real OpenRouter usage |
| `DISABLED` | off | `1` switches `decide` and `autofill` off, overriding the `flags` table |
| `NIFPT_GAP_SECONDS` / `NIFPT_PER_HOUR` / `NIFPT_PER_DAY` | 60 / 10 / 100 | nif.pt limits |
| `NIF_QUEUE_KNOWN` / `NIF_QUEUE_NEW` | 150 / 50 | Largest nif.pt queue per lane. Known installs add to the known lane, new installs to the new lane |
| `JEV_BASE_URL`, `JEV_TIMEOUT_MS`, `NIFPT_BASE_URL`, `PORT` | OpenRouter, 20000, nif.pt, 8080 | Overrides |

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
| `EVENTS_PER_BUCKET` | 20 | `/v1/events` calls per bucket per day. Each count is capped at 1,000 per call, so one bucket adds at most 9 × 1,000 × 20 = 180,000 a day; a heavy user sends a few hundred |

The bucket is `HMAC(salt, truncated Fly-Client-IP)`. The salt is random per process and per UTC day, and neither the address, the prefix nor the code is written anywhere. A missing or unreadable `Fly-Client-IP` puts the caller in one shared `unknown` bucket, so its caps are hit fast. All bucket and per-install counters are in process memory; a restart resets them and invalidates open challenges (passes stay valid). A timer clears them at 00:00 UTC even when no request arrives. Each table holds at most 50,000 networks: when full, a barely-used entry from a random sample of 16 is dropped, and if the sample holds only busy entries a network falls into one of 1,024 shared overflow entries. `/v1/challenge` is stateless and creates no entry. Run exactly one machine (see Deploy).

Levers during an attack, from gentle to firm: raise `POW_BITS`, lower `REG_PER_BUCKET` / `REG_GLOBAL_DAY`, raise `KNOWN_AFTER_DAYS`, then `flags.decide`.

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

1. Supabase (EU region): copy the session pooler connection string. Run `DATABASE_URL=... bun run migrate` (or paste `migrations/001_init.sql`, then `002_abuse.sql`, into the SQL editor). Run the migration before the new image: `002` adds `daily_spend.pool` and `nif_queue.lane`, and the new code needs both. Row level security is on for every table with no policies; this server connects as `postgres`, which bypasses it, and Supabase's public API roles get nothing.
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

Run exactly one machine: `fly scale count 1 -c proxy/fly.toml`. `fly.toml` sets `min_machines_running = 1` and `auto_stop_machines = "off"` for this reason. The network buckets, per-install counters and challenge keys are in process memory, so a stopped machine would reset every cap and invalidate open challenges, and a second machine would split the counters and make challenges from one machine fail on the other. The nif.pt limit and the in-flight Jev de-duplication also assume a single process.
