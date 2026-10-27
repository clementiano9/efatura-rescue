// Client for the key proxy (see "Proxy API contract" in ARCHITECTURE.md). Every failure becomes { ok: false, reason }.
import { CATEGORIES, checkPayload, guardAnswer, readAnswer } from "./logic.js";

export const DEFAULT_FLAGS = { decide: true, autofill: true, message: null };
export const RETRY_MIN = 30;
export const RETRY_MAX = 3600;
const FLAG_MESSAGE_MAX = 300;

const isObj = (o) => o !== null && typeof o === "object" && !Array.isArray(o);

// Flags are booleans plus one optional message per language. Anything else is ignored, never executed or used as a selector.
export function normalizeFlags(raw, fallback = DEFAULT_FLAGS) {
  if (!isObj(raw)) return fallback;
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
  };
}

const clampRetry = (s) => (Number.isFinite(s) && s >= 0 ? Math.min(RETRY_MAX, Math.max(RETRY_MIN, Math.ceil(s))) : null);

export function failureReason(status, body) {
  const code = isObj(body) && typeof body.error === "string" ? body.error : null;
  if (status === 400) return "bad_response";
  if (status === 429) return code === "global_cap" ? "global_cap" : "install_cap";
  if (status === 503) return code === "disabled" ? "disabled" : "upstream";
  return "upstream";
}

// Turns the proxy's reply into the shape content.js uses. The 0.8 gate and the amount guard are applied here, not by the server.
export function interpretDecision(status, body, payload, { retryAfterHeader, prevFlags = DEFAULT_FLAGS } = {}) {
  const flags = normalizeFlags(isObj(body) ? body.flags : null, prevFlags);
  if (status < 200 || status >= 300) {
    return { ok: false, reason: failureReason(status, body), retryAfter: clampRetry(Number(retryAfterHeader)), flags };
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

export async function postDecide({ baseUrl, installId, payload, prevFlags, fetchFn = fetch, timeoutMs = 20_000 }) {
  const problem = checkPayload(payload);
  if (problem) return { ok: false, reason: "bad_request", flags: prevFlags ?? DEFAULT_FLAGS };
  let res;
  try {
    res = await fetchFn(`${baseUrl}/v1/decide`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Install-Id": installId },
      body: JSON.stringify(payload),
      credentials: "omit",
      cache: "no-store",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    return { ok: false, reason: "network", flags: prevFlags ?? DEFAULT_FLAGS };
  }
  return interpretDecision(res.status, await readJson(res), payload, { retryAfterHeader: res.headers.get("Retry-After"), prevFlags });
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
