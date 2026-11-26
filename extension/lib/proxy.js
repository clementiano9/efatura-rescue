// Client for the key proxy (see "Proxy API contract" in ARCHITECTURE.md). Every failure becomes { ok: false, reason }.
import { CATEGORIES, checkPayload, guardAnswer, readAnswer } from "./logic.js";
import { solvePow } from "./pow.js";

export const DEFAULT_FLAGS = { decide: true, autofill: true, message: null, pay: false, price: 3.99, freeAuto: 25, season: "2027" };
export const RETRY_MIN = 30;
export const RETRY_MAX = 3600;
const FLAG_MESSAGE_MAX = 300;
const PRICE_MAX = 100;
const FREE_AUTO_MAX = 10_000;
const LIMITED = ["pass", "budget", "install", "network", "queue"];
const PASS_RE = /^\d{4}-\d{2}-\d{2}\.[\w-]{43}$/;

const isObj = (o) => o !== null && typeof o === "object" && !Array.isArray(o);

// Flags are booleans, a few bounded numbers and one optional message per language. Anything else is ignored, never executed or used as a selector.
export function normalizeFlags(raw, fallback = DEFAULT_FLAGS) {
  if (!isObj(raw)) return fallback;
  const base = { ...DEFAULT_FLAGS, ...fallback };
  let message = null;
  if (isObj(raw.message)) {
    const m = {};
    for (const lang of ["pt", "en"]) {
      const text = raw.message[lang];
      if (typeof text === "string" && text.trim()) m[lang] = text.trim().slice(0, FLAG_MESSAGE_MAX);
    }
    if (m.pt || m.en) message = m;
  }
  return {
    decide: typeof raw.decide === "boolean" ? raw.decide : fallback.decide,
    autofill: typeof raw.autofill === "boolean" ? raw.autofill : fallback.autofill,
    message,
    pay: typeof raw.pay === "boolean" ? raw.pay : base.pay,
    price: Number.isFinite(raw.price) && raw.price > 0 && raw.price <= PRICE_MAX ? Math.round(raw.price * 100) / 100 : base.price,
    freeAuto: Number.isInteger(raw.freeAuto) && raw.freeAuto >= 0 && raw.freeAuto <= FREE_AUTO_MAX ? raw.freeAuto : base.freeAuto,
    season: typeof raw.season === "string" && /^\d{4}$/.test(raw.season) ? raw.season : base.season,
  };
}

const clampRetry = (s) => (Number.isFinite(s) && s >= 0 ? Math.min(RETRY_MAX, Math.max(RETRY_MIN, Math.ceil(s))) : null);

export function failureReason(status, body) {
  const code = isObj(body) && typeof body.error === "string" ? body.error : null;
  if (status === 400) return "bad_response";
  if (status === 401) return "bad_pass";
  if (status === 429) return code === "global_cap" || code === "rate_limited" ? code : "install_cap";
  if (status === 503) return code === "disabled" ? "disabled" : "upstream";
  return "upstream";
}

// Turns the proxy's reply into the shape content.js uses. The 0.8 gate and the amount guard are applied here, not by the server.
export function interpretDecision(status, body, payload, { retryAfterHeader, prevFlags = DEFAULT_FLAGS } = {}) {
  const flags = normalizeFlags(isObj(body) ? body.flags : null, prevFlags);
  if (status < 200 || status >= 300) {
    return { ok: false, reason: failureReason(status, body), retryAfter: clampRetry(Number(retryAfterHeader)), flags };
  }
  if (isObj(body) && LIMITED.includes(body.limited)) {
    return { ok: false, reason: `limited_${body.limited}`, limited: body.limited, retryAfter: null, flags };
  }
  if (!isObj(body) || typeof body.code !== "string" || !Object.hasOwn(CATEGORIES, body.code)) return { ok: false, reason: "bad_response", flags };
  const { code } = body;
  const confidence = body.confidence;
  if (typeof confidence !== "number" || !(confidence >= 0 && confidence <= 1)) return { ok: false, reason: "bad_response", flags };

  const probabilities = {};
  if (isObj(body.probabilities)) {
    for (const [c, p] of Object.entries(body.probabilities)) if (Object.hasOwn(CATEGORIES, c) && typeof p === "number" && p >= 0 && p <= 1) probabilities[c] = p;
  }
  if (!(code in probabilities)) probabilities[code] = confidence;

  const caes = Array.isArray(body.caes) ? body.caes.filter((c) => typeof c === "string").slice(0, 20) : [];
  const answer = guardAnswer(readAnswer({ category: { choice: code, probabilities, confidence } }), payload, { caes });
  const caeKnown = body.caeKnown !== false;
  return {
    ok: true,
    ...answer,
    autoAllowed: body.autoAllowed !== false,
    paid: typeof body.paid === "boolean" ? body.paid : null,
    caeKnown,
    cached: body.cached === true,
    retryAfter: caeKnown ? null : clampRetry(Number(body.retryAfter)) ?? RETRY_MIN,
    flags,
  };
}

async function readJson(res) {
  try {
    return await res.json();
  } catch {
    return null;
  }
}

// `paid` is the season token. It rides in the body next to the payload and is left out when there is none.
export async function postDecide({ baseUrl, installId, pass, paid, payload, prevFlags, fetchFn = fetch, timeoutMs = 20_000 }) {
  const problem = checkPayload(payload);
  if (problem) return { ok: false, reason: "bad_request", flags: prevFlags ?? DEFAULT_FLAGS };
  let res;
  try {
    res = await fetchFn(`${baseUrl}/v1/decide`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Install-Id": installId, ...(pass ? { "X-Install-Pass": pass } : {}) },
      body: JSON.stringify(paid ? { ...payload, paid } : payload),
      credentials: "omit",
      cache: "no-store",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    return { ok: false, reason: "network", flags: prevFlags ?? DEFAULT_FLAGS };
  }
  return interpretDecision(res.status, await readJson(res), payload, { retryAfterHeader: res.headers.get("Retry-After"), prevFlags });
}

export async function getChallenge({ baseUrl, fetchFn = fetch, timeoutMs = 8000 }) {
  try {
    const res = await fetchFn(`${baseUrl}/v1/challenge`, { credentials: "omit", cache: "no-store", signal: AbortSignal.timeout(timeoutMs) });
    const body = await readJson(res);
    if (!res.ok || !isObj(body) || typeof body.challenge !== "string" || !Number.isInteger(body.bits)) return { ok: false, reason: "upstream" };
    return { ok: true, challenge: body.challenge, bits: body.bits };
  } catch {
    return { ok: false, reason: "network" };
  }
}

export async function postRegister({ baseUrl, installId, challenge, nonce, fetchFn = fetch, timeoutMs = 8000 }) {
  try {
    const res = await fetchFn(`${baseUrl}/v1/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Install-Id": installId },
      body: JSON.stringify({ v: 1, challenge, nonce }),
      credentials: "omit",
      cache: "no-store",
      signal: AbortSignal.timeout(timeoutMs),
    });
    const body = await readJson(res);
    if (res.ok && isObj(body) && typeof body.pass === "string" && PASS_RE.test(body.pass) && typeof body.since === "string") {
      return { ok: true, pass: body.pass, since: body.since };
    }
    const reason = isObj(body) && typeof body.error === "string" ? body.error : "upstream";
    const wait = Number(res.headers.get("Retry-After"));
    return { ok: false, reason, status: res.status, retryAfter: wait > 0 ? wait : null };
  } catch {
    return { ok: false, reason: "network" };
  }
}

export const PASS_RETRY_MIN_MS = 10 * 60_000;
export const PASS_RETRY_MAX_MS = 6 * 3600_000;

// How long to wait before registering again after a failure: the proxy's Retry-After, kept between 10 minutes and 6 hours.
export function passRetryDelayMs(res) {
  const wait = Number(res?.retryAfter) * 1000;
  return Number.isFinite(wait) && wait > 0 ? Math.min(PASS_RETRY_MAX_MS, Math.max(PASS_RETRY_MIN_MS, wait)) : PASS_RETRY_MIN_MS;
}

// Asks for a challenge, solves it and trades the solution for a signed install pass. Never throws.
// If the proxy raised the difficulty while the proof was being solved (bad_pow), it asks once more with a fresh challenge.
export async function registerInstall({ baseUrl, installId, fetchFn = fetch, solve = solvePow, budgetMs }) {
  let res;
  for (let attempt = 0; attempt < 2; attempt++) {
    const ch = await getChallenge({ baseUrl, fetchFn });
    if (!ch.ok) return ch;
    const nonce = await solve({ challenge: ch.challenge, installId, bits: ch.bits, budgetMs });
    if (nonce === null) return { ok: false, reason: "pow_timeout" };
    res = await postRegister({ baseUrl, installId, challenge: ch.challenge, nonce, fetchFn });
    if (res.ok || res.reason !== "bad_pow") return res;
  }
  return res;
}

export async function getFlags({ baseUrl, prevFlags = DEFAULT_FLAGS, fetchFn = fetch, timeoutMs = 8000 }) {
  try {
    const res = await fetchFn(`${baseUrl}/v1/flags`, { credentials: "omit", cache: "no-store", signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return { flags: prevFlags, fetched: false };
    return { flags: normalizeFlags(await readJson(res), prevFlags), fetched: true };
  } catch {
    return { flags: prevFlags, fetched: false };
  }
}

export async function postEvents({ baseUrl, body, fetchFn = fetch, timeoutMs = 10_000 }) {
  try {
    const res = await fetchFn(`${baseUrl}/v1/events`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      credentials: "omit",
      cache: "no-store",
      referrerPolicy: "no-referrer",
      signal: AbortSignal.timeout(timeoutMs),
    });
    return res.status;
  } catch {
    return 0;
  }
}
