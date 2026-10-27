// Advanced setting: the user's own keys, calling Jev (OpenRouter or TypeSafe) and nif.pt directly.
// Only used after the user turns it on in Settings, which is also when the browser asks for these hosts.
import { ALL_CODES, CATEGORIES, checkPayload, guardAnswer, jevRequest, readAnswer } from "./logic.js";

export const BYOK_ORIGINS = ["https://openrouter.ai/*", "https://api.typesafe.ai/*", "https://www.nif.pt/*"];
const NIFPT = { perMinute: 1, perHour: 10 };

const sha = async (s) =>
  [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)))].map((b) => b.toString(16).padStart(2, "0")).join("");

export const getKeys = async () => chrome.storage.local.get(["jevKey", "nifptKey"]);

export async function isEnabled() {
  const { byok } = await chrome.storage.local.get("byok");
  return byok === true && (await chrome.permissions.contains({ origins: BYOK_ORIGINS }));
}

export async function status() {
  const [{ jevKey, nifptKey }, { nifQueue = [] }] = await Promise.all([getKeys(), chrome.storage.local.get("nifQueue")]);
  return { hasJevKey: Boolean(jevKey), hasNifptKey: Boolean(nifptKey), queued: nifQueue.length };
}

const cachedNif = async (nif) => (await chrome.storage.local.get(`nif:${nif}`))[`nif:${nif}`] ?? null;

export async function enqueueNif(nif) {
  const { nifQueue = [] } = await chrome.storage.local.get("nifQueue");
  if (!nifQueue.includes(nif)) await chrome.storage.local.set({ nifQueue: [...nifQueue, nif] });
}

export async function processNifQueue(onResolved) {
  const { nifQueue = [], nifCalls = [] } = await chrome.storage.local.get(["nifQueue", "nifCalls"]);
  if (!nifQueue.length || !(await isEnabled())) return;
  const now = Date.now();
  const recent = nifCalls.filter((t) => now - t < 3600_000);
  if (recent.some((t) => now - t < 60_000 / NIFPT.perMinute) || recent.length >= NIFPT.perHour) return;

  const { nifptKey } = await getKeys();
  if (!nifptKey) return;
  const nif = nifQueue[0];
  await chrome.storage.local.set({ nifCalls: [...recent, now] });
  try {
    const data = await (await fetch(`https://www.nif.pt/?json=1&q=${encodeURIComponent(nif)}&key=${encodeURIComponent(nifptKey)}`)).json();
    if (data.result !== "success") throw new Error(data.message ?? "nif.pt error");
    const rec = data.records?.[nif];
    const cae = rec?.cae;
    const entry = { name: rec?.title ?? "", caes: (Array.isArray(cae) ? cae : cae ? [cae] : []).map(String), activity: rec?.activity ?? "", fetchedAt: now };
    await chrome.storage.local.set({ [`nif:${nif}`]: entry, nifQueue: nifQueue.slice(1) });
    onResolved?.(nif);
  } catch (e) {
    console.log("nif.pt lookup failed, will retry", nif, e.message);
  }
}

async function askJev(body, jevKey) {
  const key = `jev:${await sha(JSON.stringify(body))}`;
  const hit = (await chrome.storage.local.get(key))[key];
  if (hit) return { ...hit, cached: true };

  const base = jevKey.startsWith("sk-or-") ? "https://openrouter.ai/api" : "https://api.typesafe.ai";
  const res = await fetch(`${base}/v1/systemone`, {
    method: "POST",
    headers: { Authorization: `Bearer ${jevKey}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`Jev ${res.status}`);
  const entry = { answers: (await res.json()).answers };
  await chrome.storage.local.set({ [key]: entry });
  return { ...entry, cached: false };
}

export async function decideByok(payload) {
  if (checkPayload(payload)) return { ok: false, reason: "bad_request" };
  const { jevKey } = await getKeys();
  if (!jevKey) return { ok: false, reason: "byokMissing" };
  const nif = await cachedNif(payload.nif);
  if (!nif) await enqueueNif(payload.nif);
  try {
    const { answers, cached } = await askJev(jevRequest(payload, nif ?? {}, ALL_CODES), jevKey);
    const answer = readAnswer(answers);
    if (!Object.hasOwn(CATEGORIES, answer.code) || typeof answer.confidence !== "number") return { ok: false, reason: "bad_response" };
    return { ok: true, ...guardAnswer(answer, payload, nif ?? {}), cached, caeKnown: Boolean(nif), retryAfter: null, newMerchant: !nif };
  } catch {
    return { ok: false, reason: "upstream" };
  }
}
