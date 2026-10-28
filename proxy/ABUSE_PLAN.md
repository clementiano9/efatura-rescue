# Abuse plan: signed install pass + salted network buckets + split budget

## Problem
`Origin` and a fresh `X-Install-Id` cost an attacker nothing, so the only real limit is the global €5/day (500 Jev misses) and the shared nif.pt queue (100 lookups/day). One actor can use both up and turn every real user's rows amber.

## Chosen mechanism
1. **Install pass:** once per install, the extension solves a small proof of work (SHA-256, `POW_BITS` leading zero bits, about 1-3 s in the service worker at install time). The proxy returns a pass `since.HMAC(PASS_SECRET, installId|since)`. The proxy stores nothing per install. The pass proves the install did the work and shows how many days ago it registered.
2. **Network bucket:** `HMAC(memSalt, IP prefix)` from `Fly-Client-IP` ([Fly docs](https://fly.io/docs/networking/request-headers/)): IPv4 /24, IPv6 /48. `memSalt` is random at boot and at 00:00 UTC, and is never written anywhere. The bucket codes and their counters live only in process memory and are cleared at 00:00 UTC.
3. **Tiers and split budget:** *anon* (no or invalid pass) gets cache hits and known merchants only. *new* (pass younger than `KNOWN_AFTER_DAYS`) spends from the open pool (40%). *known* spends from the known pool (60%), then from the open pool. Each tier also has per-install and per-bucket miss caps, and each bucket has a registration cap. An attacker with fresh installs can drain only the open pool. Installs known before the attack keep their 60%.
4. **Fall back to amber:** when a pool or cap is used up, `/v1/decide` returns `200` with `action:"ask"` and `limited` set. Cache hits for other rows go on working. The client does not block the run.
5. **nif.pt lanes:** the queue has a known lane (150 slots) and a new lane (50). The pump serves the known lane first, and 70% of daily nif.pt calls are kept for it. Anon requests never add to the queue. Each install and each bucket can add only a few NIFs per day.

Rejected: **Private State Tokens / Privacy Pass.** The issuer still needs a signal of its own to attest, needs Chrome issuer registration renewed every 6 months, and is built for web origins ([PST registration](https://github.com/GoogleChrome/private-tokens/blob/main/PST-Registration.md)). That is too heavy for a free MVP. **chrome.identity / Google sign-in.** It is an account in disguise: `identity.email` brings in the user's email (new PII) and returns nothing for users who are not signed in ([docs](https://developer.chrome.com/docs/extensions/reference/api/identity)). Turnstile is also out because it works only on http(s) pages ([FAQ](https://developers.cloudflare.com/turnstile/troubleshooting/troubleshooting-faqs)).

## API changes (contract v1, additive)
- `GET /v1/challenge` → `{ v:1, challenge, bits, exp }`. `challenge` = b64url(random16 ‖ exp ‖ bits) ‖ HMAC(bootKey), fixed width, so its fields cannot be spliced ([ALTCHA CVE-2025-68113](https://nvd.nist.gov/vuln/detail/CVE-2025-68113)).
- `POST /v1/register`, header `X-Install-Id`, body `{ v:1, challenge, nonce }`. PoW: `SHA-256(challenge ":" installId ":" nonce)` must have at least `bits` leading zero bits. Reply `{ pass, since, flags }`. Errors: `400 bad_pow`, `409 spent` (replay), `429 register_cap`.
- `POST /v1/decide`: new optional header `X-Install-Pass`. New response field `limited`: `"pass"|"budget"|"install"|"network"|"queue"` (always sent with `action:"ask"`). New errors: `401 bad_pass` (the client registers again, once), `429 rate_limited` (short `Retry-After`, does not block). The proxy no longer sends `429 global_cap` on decide.
- CORS `Allow-Headers` adds `X-Install-Pass`. `/v1/events`: a cap per bucket per day; no new fields.

## Files
- `proxy/guard.ts` (new): bucket key, in-memory salted counters with day rollover, token bucket, challenge sign/verify plus a spent set (the boot key makes old challenges invalid after a restart), pass sign/verify, tier.
- `proxy/app.ts`: two new routes; read `Fly-Client-IP`; tier checks before `nif.resolve` and `sharedJev`; replies with `limited` in place of `global_cap`; rate limit for each bucket.
- `proxy/config.ts`: the env vars below. `proxy/fly.toml`: non-secret defaults. Add `PASS_SECRET` as a Fly secret.
- `proxy/storage.ts`, `postgres.ts`, `memory.ts`: `reserveSpend(day, cost, cap, pool)`; `enqueueNif(nif, at, lane)` (raises the lane to known if needed); `nextNifJob` and `reserveNifSlot` take the lane.
- `proxy/migrations/002_abuse.sql`: `daily_spend.pool` (primary key day+pool), `nif_queue.lane`. No IP and no install data.
- `proxy/nif.ts`: `resolve(nif, lane | null)`. Null means look up only, never add to the queue.
- `proxy/app.test.ts`, `testkit.ts`: the tests below, plus helpers for `Fly-Client-IP` and the pass.
- `extension/lib/pow.js` (new): solver that checks a batch of nonces per `crypto.subtle` loop and has a time budget.
- `extension/lib/proxy.js`: `getChallenge`, `postRegister`, header on `postDecide`, parse `limited`, `rate_limited` does not block.
- `extension/background.js`: `ensurePass()` on install and when the pass is missing (no wait during a decide); keep `{pass, since}` in `chrome.storage.local`; on `bad_pass`, clear it and register once.
- `extension/_locales/*/messages.json`: `error_limited_*` text for amber rows. `ARCHITECTURE.md`: contract section.

## Tests
- Spoofed `Origin` with no pass: cache hit answered; on a miss, no spend, no queue add, `limited:"pass"`.
- Rotating install IDs from one bucket: registration 4 gets `register_cap`; spend does not change.
- Replayed PoW gets `409`. Expired challenge, tampered `bits`/`exp` splice, and a challenge from before a restart are rejected.
- A forged pass, a pass for another install ID, and a pass with a future or edited `since` get `401`.
- Open pool drained by 20 new passes on 5 buckets: a known install still gets a Jev answer. When both pools are empty: `200 ask limited:"budget"`, cache hits still answered.
- Queue flood: 1,000 valid random NIFs from new installs on 20 buckets. New lane stays at 50 or fewer; a NIF from a known install is queued and looked up first.
- Addresses in the same IPv6 /48 share one bucket. A missing `Fly-Client-IP` goes to a small shared `unknown` bucket. A burst gets `rate_limited`.
- Day rollover changes `memSalt` and empties the maps. A dump of the memory store after a test run has no IP and no prefix.
- Extension: `pow.js` solves `bits=8` and stops at its time budget; decide works with no pass; `limited` makes the row amber and the run goes on.
- Deploy check: `curl -H 'Fly-Client-IP: 1.2.3.4'` against prod gets the real bucket, which shows that the Fly proxy overwrites the header.

## Privacy text to change
- `site/privacidade.html` §4, after "O nosso código não guarda o endereço IP.": add "Para travar abusos, o servidor calcula, só em memória, um código a partir da rede do seu endereço IP (sem os últimos dígitos) e de um segredo aleatório que muda todos os dias às 00:00 UTC. Este código e os seus contadores nunca são escritos em disco e desaparecem no fim do dia." The same goes into `site/en/privacy.html` line 79.
- §7 table: add a row "Contadores por rede | Código da rede (ver secção 4) e número de pedidos | Só em memória; apagados às 00:00 UTC".
- §8 "Serve para limitar cada instalação a cerca de 300 faturas por dia." becomes: "Serve para limitar cada instalação por dia. Na primeira utilização, a extensão faz um pequeno cálculo e o servidor devolve um passe assinado com a data de registo; o passe fica no seu Chrome e não contém nada sobre si." The same goes into EN line 117. §13: add "e os contadores por rede" to the first paragraph.
- `store/data-disclosure.md` Location row: "…is not stored by our code. For rate limits, a salted code of the truncated IP is kept in server memory for the day, then discarded." The storage justification adds "a signed install pass".

## Residual risk
- An attacker with many /24s (residential proxies, botnet) and GPU proof of work can drain the open pool. After `KNOWN_AFTER_DAYS` with farmed passes, they can also drain the known pool. Spend still stops at €5 per day. The levers are `POW_BITS`, `REG_PER_BUCKET`, `KNOWN_AFTER_DAYS` and `flags.decide`. Phase 2: a client-held signed count of active days.
- Carrier-grade NAT (mobile, offices) puts real users in one bucket, which gives false amber rows. `Origin` stays spoofable; it is only a cheap filter now. A restart resets the in-memory counters.
- A truncated, salted IP code is still pseudonymous personal data while it is in memory. The legal basis is legitimate interest (§13).

## Config (default)
`REQUIRE_PASS=true` · `PASS_SECRET` (secret, required) · `PASS_MAX_AGE_DAYS=365` · `POW_BITS=20` · `CHALLENGE_TTL_S=600` · `KNOWN_AFTER_DAYS=3` · `KNOWN_POOL_SHARE=0.6` · `MISSES_NEW_INSTALL=40` · `MISSES_KNOWN_INSTALL=120` · `MISSES_PER_BUCKET=100` · `REQS_PER_BUCKET_DAY=1500` · `RATE_PER_BUCKET=5/s burst 40` · `REG_PER_BUCKET=3` · `REG_GLOBAL_DAY=300` · `IPV4_PREFIX=24` · `IPV6_PREFIX=48` · `NIF_QUEUE_KNOWN=150` · `NIF_QUEUE_NEW=50` · `NIF_KNOWN_SHARE=0.7` · `NIF_ENQ_NEW_INSTALL=10` · `NIF_ENQ_KNOWN_INSTALL=30` · `NIF_ENQ_PER_BUCKET=30` · `EVENTS_PER_BUCKET=20` · existing: `INSTALL_DAILY_CAP=300`, `DAILY_SPEND_EUR=5`.
