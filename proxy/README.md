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
| `NIF_QUEUE_MAX` | 200 | Largest nif.pt queue |
| `JEV_BASE_URL`, `JEV_TIMEOUT_MS`, `NIFPT_BASE_URL`, `PORT` | OpenRouter, 20000, nif.pt, 8080 | Overrides |

## Run locally

```sh
cd proxy
bun test                      # in-memory tests plus the SQL tests on PGlite (real Postgres in WASM)
bun run typecheck
DATABASE_URL=... bun run migrate
DATABASE_URL=... OPENROUTER_KEY=... NIFPT_KEY=... ALLOWED_EXTENSION_ID=<id> bun server.ts
```

## Off switch

```sql
update flags set decide = false, autofill = false, message = '{"pt":"Em manutenção.","en":"Down for maintenance."}';
```

Takes effect within about 10 seconds. `DISABLED=1` does the same without the database. `flags` holds two booleans and one message, never selectors.

## Deploy (owner runs these; nothing here has been run)

1. Supabase (EU region): copy the session pooler connection string. Run `DATABASE_URL=... bun run migrate` (or paste `migrations/001_init.sql` into the SQL editor). Row level security is on for every table with no policies; this server connects as `postgres`, which bypasses it, and Supabase's public API roles get nothing.
2. From the repo root (the image needs `extension/lib/logic.js`):
   ```sh
   fly apps create efatura-rescue-proxy
   fly secrets set -c proxy/fly.toml DATABASE_URL=... OPENROUTER_KEY=... NIFPT_KEY=... ALLOWED_EXTENSION_ID=<id>
   fly deploy . -c proxy/fly.toml
   fly scale count 1 -c proxy/fly.toml
   ```
   The build context and Dockerfile path are not verified; if `fly deploy` cannot find the Dockerfile, run it from `proxy/` as `fly deploy .. -c fly.toml --dockerfile proxy/Dockerfile`.
3. Check: `curl -H "Origin: chrome-extension://<id>" https://efatura-rescue-proxy.fly.dev/v1/flags`.
4. OpenRouter: turn on the setting that keeps your data out of model training and set a monthly credit limit on the key.

Run one machine only. The nif.pt limit and the in-flight Jev de-duplication assume a single process.
