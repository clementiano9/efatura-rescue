// The paid season pass: free-fill counter, unlock code, signed token, checkout, polling and recovery.
// Pure helpers plus small storage and network wrappers, so tests can pass fake storage areas and fetch.
// Nothing here ever goes into the anonymous events; the code and token only travel to the proxy.
export const DEFAULT_SEASON = "2027";
export const CODE_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
export const CODE_LENGTH = 16;
export const TOKEN_KEY = "paidToken";
export const FREE_KEY = "freeUsed";
export const PENDING_KEY = "pendingUnlock";
export const CODE_KEY = "unlockCode";
export const UNLOCK_ERROR_KEY = "unlockError";

export const POLL_MIN_MS = 15_000;
export const POLL_MAX_MS = 10 * 60_000;
export const POLL_GIVE_UP_MS = 86_400_000;
export const OPEN_GIVE_UP_MS = 30 * 60_000;
export const MAX_NOT_FOUND = 3;

const isObj = (o) => o !== null && typeof o === "object" && !Array.isArray(o);
const safe = async (fn) => {
  try {
    await fn();
  } catch {}
};
const areasOf = () => ({ sync: globalThis.chrome?.storage?.sync, local: globalThis.chrome?.storage?.local });

// ---------- Unlock code ----------

// 10 random bytes are 80 bits, which is exactly 16 symbols of 5 bits.
export function generateCode(random = (n) => crypto.getRandomValues(new Uint8Array(n))) {
  let acc = 0;
  let bits = 0;
  let out = "";
  for (const byte of random(10)) {
    acc = (acc << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += CODE_ALPHABET[(acc >> (bits - 5)) & 31];
      bits -= 5;
    }
    acc &= (1 << bits) - 1;
  }
  return out;
}

export const formatCode = (raw) => raw.match(/.{4}/g).join("-");

// Same rules as the server: upper case, no dashes or spaces, I and L read as 1, O reads as 0.
export function normalizeCode(input) {
  const raw = String(input ?? "").toUpperCase().replace(/[-\s]/g, "").replace(/[IL]/g, "1").replace(/O/g, "0");
  return /^[0-9A-HJKMNP-TV-Z]{16}$/.test(raw) ? raw : null;
}

// ---------- Token ----------

function decodePayload(part) {
  try {
    const b64 = part.replace(/-/g, "+").replace(/_/g, "/");
    const bytes = Uint8Array.from(atob(b64.padEnd(Math.ceil(b64.length / 4) * 4, "=")), (c) => c.charCodeAt(0));
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return null;
  }
}

// The extension cannot check the signature (the secret stays on the server): it only checks the shape and the season.
export function parseToken(token) {
  if (typeof token !== "string" || token.length > 600) return null;
  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== "p1" || !parts[1] || !parts[2]) return null;
  const p = decodePayload(parts[1]);
  if (!isObj(p) || typeof p.s !== "string" || !/^[0-9a-f]{16}$/.test(p.h ?? "") || !Number.isFinite(p.iat)) return null;
  return p;
}

export const tokenValid = (token, season) => parseToken(token)?.s === season;

// Both areas hold the token: sync follows the user to their other browsers, local survives if sync is off.
// If only one has it, the other is filled in.
export async function loadToken(season, areas = areasOf()) {
  const read = async (area) => {
    try {
      return (await area?.get(TOKEN_KEY))?.[TOKEN_KEY] ?? null;
    } catch {
      return null;
    }
  };
  const [fromSync, fromLocal] = await Promise.all([read(areas.sync), read(areas.local)]);
  const token = [fromLocal, fromSync].find((t) => t && tokenValid(t, season)) ?? null;
  if (token) {
    if (fromLocal !== token) await safe(() => areas.local?.set({ [TOKEN_KEY]: token }));
    if (fromSync !== token) await safe(() => areas.sync?.set({ [TOKEN_KEY]: token }));
  }
  return token;
}

export async function saveToken(token, areas = areasOf()) {
  await Promise.all([safe(() => areas.local?.set({ [TOKEN_KEY]: token })), safe(() => areas.sync?.set({ [TOKEN_KEY]: token }))]);
}

export async function clearToken(areas = areasOf()) {
  await Promise.all([safe(() => areas.local?.remove(TOKEN_KEY)), safe(() => areas.sync?.remove(TOKEN_KEY))]);
}

// ---------- Free counter: one slot per invoice id, so running the same invoices again never uses a second slot ----------

export function claimFreeIn(state, { id, season, limit }) {
  const ids = isObj(state) && state.season === season && Array.isArray(state.ids) ? state.ids : [];
  const key = String(id);
  if (ids.includes(key)) return { allowed: true, state: { season, ids }, used: ids.length };
  if (ids.length >= limit) return { allowed: false, state: { season, ids }, used: ids.length };
  const next = [...ids, key];
  return { allowed: true, state: { season, ids: next }, used: next.length };
}

// Callers run this one at a time (the background worker holds a lock), so two parallel rows cannot take the same slot.
export async function claimFree({ id, season, limit, local = areasOf().local }) {
  const stored = (await local.get(FREE_KEY))[FREE_KEY];
  const res = claimFreeIn(stored, { id, season, limit });
  const before = isObj(stored) && stored.season === season && Array.isArray(stored.ids) ? stored.ids.length : -1;
  if (res.state.ids.length !== before) await local.set({ [FREE_KEY]: res.state });
  return { allowed: res.allowed, used: res.used };
}

export async function freeUsed(season, local = areasOf().local) {
  const stored = (await local.get(FREE_KEY))[FREE_KEY];
  return isObj(stored) && stored.season === season && Array.isArray(stored.ids) ? stored.ids.length : 0;
}

// ---------- Network: all calls end as a plain result, never a throw ----------

async function readJson(res) {
  try {
    return await res.json();
  } catch {
    return null;
  }
}

export const isEmail = (s) => typeof s === "string" && s.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s);

// Stripe's hosted page only. A reply from the proxy that points anywhere else is not opened.
export function safeCheckoutUrl(url) {
  try {
    const u = new URL(url);
    return u.protocol === "https:" && (u.hostname === "stripe.com" || u.hostname.endsWith(".stripe.com")) ? u.href : null;
  } catch {
    return null;
  }
}

export async function postCheckout({ baseUrl, code, lang, fetchFn = fetch, timeoutMs = 15_000 }) {
  try {
    const res = await fetchFn(`${baseUrl}/v1/checkout`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: formatCode(code), lang: lang === "en" ? "en" : "pt" }),
      credentials: "omit",
      cache: "no-store",
      signal: AbortSignal.timeout(timeoutMs),
    });
    const body = await readJson(res);
    if (res.status === 503 && body?.error === "pay_off") return { ok: false, reason: "pay_off" };
    const url = res.ok && isObj(body) ? safeCheckoutUrl(body.url) : null;
    if (!url) return { ok: false, reason: res.ok ? "bad_response" : "upstream" };
    return { ok: true, url };
  } catch {
    return { ok: false, reason: "network" };
  }
}

export function interpretUnlock(status, body, season) {
  if (status === 200 && isObj(body)) {
    if (body.status === "paid") return typeof body.token === "string" && tokenValid(body.token, season) ? { kind: "paid", token: body.token } : { kind: "error" };
    if (body.status === "pending") return { kind: "pending" };
    if (body.status === "open") return { kind: "open" };
  }
  if (status === 404) return { kind: "unknown" };
  if (status === 409) return { kind: "activation_limit" };
  if (status === 410) return { kind: "revoked" };
  return { kind: "error" };
}

export async function getUnlock({ baseUrl, code, season, fetchFn = fetch, timeoutMs = 10_000 }) {
  try {
    const res = await fetchFn(`${baseUrl}/v1/unlock?code=${encodeURIComponent(formatCode(code))}`, {
      credentials: "omit",
      cache: "no-store",
      signal: AbortSignal.timeout(timeoutMs),
    });
    return interpretUnlock(res.status, await readJson(res), season);
  } catch {
    return { kind: "network" };
  }
}

// The server answers the same way for every email, so the extension cannot tell whether one had paid either.
export async function postRecover({ baseUrl, email, lang, fetchFn = fetch, timeoutMs = 15_000 }) {
  if (!isEmail(email)) return { ok: false, reason: "bad_email" };
  try {
    const res = await fetchFn(`${baseUrl}/v1/recover`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, lang: lang === "en" ? "en" : "pt" }),
      credentials: "omit",
      cache: "no-store",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status === 429) return { ok: false, reason: "rate_limited" };
    return res.ok ? { ok: true } : { ok: false, reason: "upstream" };
  } catch {
    return { ok: false, reason: "network" };
  }
}

// ---------- Polling after checkout ----------

export const pollDelayMs = (attempts) => Math.min(POLL_MAX_MS, POLL_MIN_MS * 2 ** Math.floor(attempts / 3));

export const newPending = (code, now = Date.now()) => ({ code, startedAt: now, attempts: 0, nextAt: now, sawPending: false, notFound: 0 });

export const pollDue = (pending, now = Date.now()) => Boolean(pending) && now >= pending.nextAt;

// One poll result in, the next pending state out. `done` is set when polling should stop: a token, a refusal, or giving up.
export function advancePending(pending, result, now = Date.now()) {
  if (result.kind === "paid") return { pending: null, done: "paid" };
  if (result.kind === "activation_limit" || result.kind === "revoked") return { pending: null, done: result.kind };
  if (now - pending.startedAt > POLL_GIVE_UP_MS) return { pending: null, done: "expired" };
  // "open" is a Stripe page that was started but not finished. It is polled quietly for 30 minutes, then dropped without a message.
  if (result.kind === "open" && !pending.sawPending && now - pending.startedAt > OPEN_GIVE_UP_MS) return { pending: null, done: "abandoned" };
  const attempts = pending.attempts + 1;
  const next = { ...pending, attempts, nextAt: now + pollDelayMs(attempts) };
  if (result.kind === "pending") next.sawPending = true;
  if (result.kind === "unknown") {
    next.notFound = pending.notFound + 1;
    if (next.notFound >= MAX_NOT_FOUND) return { pending: null, done: "unknown" };
  }
  return { pending: next, done: null };
}
