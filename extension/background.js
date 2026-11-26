import * as byok from "./lib/byok.js";
import { applyEvent, completedDays, dailyBody, dueRetention, emptyState, isEmpty, pruneDays, utcDay } from "./lib/events.js";
import * as lic from "./lib/license.js";
import { DEFAULT_FLAGS, PASS_RETRY_MIN_MS, RETRY_MIN, getFlags, passRetryDelayMs, postDecide, postEvents, registerInstall } from "./lib/proxy.js";

const PROXY_URL = "https://efatura-rescue-proxy.fly.dev";

const FLAGS_TTL_MS = 5 * 60_000;
const WAIT_MAX_AGE_MS = 30 * 60_000;
const WAIT_MAX_ATTEMPTS = 6;
const RETRIES_PER_ALARM = 5;
const BLOCKING = new Set(["install_cap", "global_cap", "disabled"]);

const chains = {};
const locked = (name, fn) => (chains[name] = (chains[name] ?? Promise.resolve()).then(fn, fn));

// ---------- Anonymous install ID: sent only to /v1/decide, never with events ----------

let installIdPromise;
function installId() {
  installIdPromise ??= (async () => {
    const { installId: stored } = await chrome.storage.local.get("installId");
    if (stored) return stored;
    const fresh = crypto.randomUUID();
    await chrome.storage.local.set({ installId: fresh });
    return fresh;
  })();
  return installIdPromise;
}

chrome.runtime.onInstalled.addListener(async ({ reason }) => {
  await installId();
  if (reason === "install") await chrome.storage.local.set({ installedAt: utcDay() });
  syncAlarms();
  ensurePass();
});

// ---------- Install pass: a one-off proof of work, always in the background so a decide never waits for it ----------

const loadPass = async () => (await chrome.storage.local.get("pass")).pass ?? null;

function ensurePass() {
  return locked("pass", async () => {
    try {
      if ((await byok.isEnabled()) || (await loadPass())) return;
      const { passRetryAt = 0 } = await chrome.storage.local.get("passRetryAt");
      if (Date.now() < passRetryAt) return;
      await chrome.storage.local.set({ passRetryAt: Date.now() + PASS_RETRY_MIN_MS });
      const res = await registerInstall({ baseUrl: PROXY_URL, installId: await installId() });
      if (res.ok) await storePass({ pass: res.pass, since: res.since });
      else await chrome.storage.local.set({ passRetryAt: Date.now() + passRetryDelayMs(res) });
    } catch {}
  });
}

// A late bad_pass reply must not delete a newer pass that was stored in the meantime. These two use their own short lock,
// not the "pass" lock that ensurePass holds during the proof of work, so a decide never waits for that work.
const storePass = (value) => locked("passStore", () => chrome.storage.local.set({ pass: value }));
const dropPass = (sent) =>
  locked("passStore", async () => {
    if ((await loadPass())?.pass === sent) await chrome.storage.local.remove("pass");
  });

// Without a pass the proxy still answers cached and known merchants. A refused pass is dropped and renewed once, and this ask goes on without it.
// The season token goes along while payments are on; if the proxy says it was not accepted (refunded), it is dropped.
async function askProxy(payload, prevFlags) {
  const paid = prevFlags.pay ? await lic.loadToken(seasonOf(prevFlags)) : null;
  const base = { baseUrl: PROXY_URL, installId: await installId(), payload, prevFlags, paid };
  const stored = await loadPass();
  if (!stored) ensurePass();
  let res = await postDecide({ ...base, pass: stored?.pass });
  if (!res.ok && res.reason === "bad_pass") {
    await dropPass(stored?.pass);
    ensurePass();
    res = await postDecide(base);
  }
  if (paid && res.ok && res.paid === false) await dropToken(paid);
  return res;
}

// ---------- Remote flags ----------

async function loadFlags() {
  const { flags } = await chrome.storage.local.get("flags");
  return flags ?? DEFAULT_FLAGS;
}

const saveFlags = (flags) => chrome.storage.local.set({ flags, flagsAt: Date.now() });

async function currentFlags(force = false) {
  const { flags = DEFAULT_FLAGS, flagsAt = 0 } = await chrome.storage.local.get(["flags", "flagsAt"]);
  if (!force && Date.now() - flagsAt < FLAGS_TTL_MS) return flags;
  const res = await getFlags({ baseUrl: PROXY_URL, prevFlags: flags });
  if (res.fetched) await saveFlags(res.flags);
  return res.flags;
}

// ---------- Merchants without a known activity: re-ask later, then tell only the tabs that asked ----------

const loadWaiting = async () => (await chrome.storage.local.get("waiting")).waiting ?? {};
const saveWaiting = (waiting) => chrome.storage.local.set({ waiting });

function addWaiting(nif, tabId, payload, delaySeconds) {
  return locked("waiting", async () => {
    const waiting = await loadWaiting();
    const now = Date.now();
    const w = waiting[nif] ?? { since: now, attempts: 0, tabs: [], payload };
    if (tabId != null && !w.tabs.includes(tabId)) w.tabs.push(tabId);
    if (payload) {
      w.payload ??= payload;
      w.due = Math.min(w.due ?? Infinity, now + delaySeconds * 1000);
    }
    waiting[nif] = w;
    await saveWaiting(waiting);
    await scheduleRetry();
  });
}

function notifyMerchant(nif) {
  return locked("waiting", async () => {
    const waiting = await loadWaiting();
    const w = waiting[nif];
    if (!w) return;
    delete waiting[nif];
    await saveWaiting(waiting);
    for (const tabId of w.tabs) chrome.tabs.sendMessage(tabId, { type: "nif-updated", nif }).catch(() => {});
  });
}

async function scheduleRetry() {
  const dues = Object.values(await loadWaiting()).map((w) => w.due).filter(Number.isFinite);
  if (!dues.length) return chrome.alarms.clear("merchantRetry");
  chrome.alarms.create("merchantRetry", { when: Math.max(Math.min(...dues), Date.now() + RETRY_MIN * 1000) });
}

async function retryWaiting() {
  const flags = await loadFlags();
  const now = Date.now();
  const waiting = await locked("waiting", async () => {
    const current = await loadWaiting();
    for (const [nif, w] of Object.entries(current)) if (now - w.since > WAIT_MAX_AGE_MS || w.attempts >= WAIT_MAX_ATTEMPTS) delete current[nif];
    await saveWaiting(current);
    return current;
  });

  if (flags.decide && !(await byok.isEnabled())) {
    const due = Object.entries(waiting).filter(([, w]) => w.payload && w.due <= now).slice(0, RETRIES_PER_ALARM);
    for (const [nif, w] of due) {
      const res = await askProxy(w.payload, flags);
      await saveFlags(res.flags);
      if (res.ok && res.caeKnown) {
        await notifyMerchant(nif);
        continue;
      }
      await locked("waiting", async () => {
        const current = await loadWaiting();
        if (!current[nif]) return;
        current[nif].attempts += 1;
        current[nif].due = Date.now() + (res.retryAfter ?? 60) * 1000;
        await saveWaiting(current);
      });
      if (!res.ok && BLOCKING.has(res.reason)) break;
    }
  }
  await scheduleRetry();
}

// ---------- Deciding ----------

let blocked = null;

async function decide(payload, tabId) {
  if (blocked && Date.now() < blocked.until) return blocked.result;

  const prevFlags = await loadFlags();
  if (await byok.isEnabled()) {
    const res = await byok.decideByok(payload);
    if (res.ok && res.newMerchant) await addWaiting(payload.nif, tabId, null, 0);
    if (res.ok && !res.newMerchant) await notifyIfWaiting(payload.nif);
    return { ...res, byok: true, flags: prevFlags };
  }

  const res = await askProxy(payload, prevFlags);
  await saveFlags(res.flags);
  if (!res.ok) recordEvent("proxy_fail", { reason: res.reason }).catch(() => {});
  if (!res.ok && BLOCKING.has(res.reason)) {
    blocked = { until: Date.now() + (res.retryAfter ?? 600) * 1000, result: res };
  } else if (res.ok && !res.caeKnown) {
    await addWaiting(payload.nif, tabId, payload, res.retryAfter ?? RETRY_MIN);
  } else if (res.ok) {
    await notifyIfWaiting(payload.nif);
  }
  return res;
}

async function notifyIfWaiting(nif) {
  if ((await loadWaiting())[nif]) await notifyMerchant(nif);
}

// ---------- Anonymous daily totals ----------

const eventsOn = async () => (await chrome.storage.local.get("sendEvents")).sendEvents !== false;

function recordEvent(name, data) {
  return locked("events", async () => {
    if (!(await eventsOn())) return;
    const { eventState } = await chrome.storage.local.get("eventState");
    const next = pruneDays(applyEvent(eventState ?? emptyState(), name, data));
    await chrome.storage.local.set({ eventState: next });
  });
}

function flushEvents() {
  return locked("events", async () => {
    if (!(await eventsOn())) return chrome.storage.local.remove("eventState");
    const { eventState: stored } = await chrome.storage.local.get("eventState");
    if (!stored) return;
    const eventState = dueRetention(stored);
    for (const day of completedDays(eventState)) {
      const counts = eventState.days[day];
      if (!isEmpty(counts)) {
        const status = await postEvents({ baseUrl: PROXY_URL, body: dailyBody(day, counts) });
        if (!(status >= 200 && status < 300) && status !== 400) break;
      }
      delete eventState.days[day];
    }
    await chrome.storage.local.set({ eventState });
  });
}

// ---------- Season pass: free counter, checkout, polling for the token ----------

const seasonOf = (flags) => flags?.season ?? lic.DEFAULT_SEASON;
const FREE_AUTO_DEFAULT = DEFAULT_FLAGS.freeAuto;

// A late "not accepted" reply must not delete a newer token that was stored in the meantime.
const dropToken = (sent) =>
  locked("token", async () => {
    if ((await chrome.storage.local.get(lic.TOKEN_KEY))[lic.TOKEN_KEY] === sent) await lic.clearToken();
  });

async function licenseStatus() {
  const flags = await currentFlags();
  const season = seasonOf(flags);
  const [token, used, stored] = await Promise.all([
    lic.loadToken(season),
    lic.freeUsed(season),
    chrome.storage.local.get([lic.PENDING_KEY, lic.CODE_KEY, lic.UNLOCK_ERROR_KEY, "wouldPay"]),
  ]);
  const pending = stored[lic.PENDING_KEY];
  return {
    pay: flags.pay === true,
    season,
    price: flags.price ?? DEFAULT_FLAGS.price,
    limit: flags.freeAuto ?? FREE_AUTO_DEFAULT,
    used,
    paid: Boolean(token),
    pending: pending ? { sawPending: pending.sawPending } : null,
    code: stored[lic.CODE_KEY] ? lic.formatCode(stored[lic.CODE_KEY]) : null,
    error: stored[lic.UNLOCK_ERROR_KEY]?.kind ?? null,
    asked: stored.wouldPay?.[season] === true,
  };
}

// One slot per invoice. A paid pass lets everything through; the proxy's daily backstop (autoAllowed false) never uses a slot.
function claimFreeFill(id, autoAllowed) {
  return locked("free", async () => {
    const flags = await loadFlags();
    const season = seasonOf(flags);
    if (await lic.loadToken(season)) return { allowed: true, paid: true };
    if (!autoAllowed) return { allowed: false, paid: false };
    const limit = flags.freeAuto ?? FREE_AUTO_DEFAULT;
    const res = await lic.claimFree({ id, season, limit, local: chrome.storage.local });
    return { allowed: res.allowed, paid: false, used: res.used, limit };
  });
}

async function syncPollAlarm() {
  const { [lic.PENDING_KEY]: pending } = await chrome.storage.local.get(lic.PENDING_KEY);
  if (pending) await ensureAlarm("licensePoll", { delayInMinutes: 0.5, periodInMinutes: 0.5 });
  else chrome.alarms.clear("licensePoll");
}

async function onPaid(token, code) {
  await lic.saveToken(token);
  await chrome.storage.local.set({ [lic.CODE_KEY]: code });
  await chrome.storage.local.remove([lic.PENDING_KEY, lic.UNLOCK_ERROR_KEY]);
  await recordEvent("unlocked", {});
}

// Called by the alarm and, with `soon`, when the user comes back to the e-Fatura tab (at most every 10 seconds).
function pollUnlock({ soon = false } = {}) {
  return locked("license", async () => {
    const { [lic.PENDING_KEY]: pending } = await chrome.storage.local.get(lic.PENDING_KEY);
    const now = Date.now();
    if (pending && (soon ? now - (pending.lastPoll ?? 0) >= 10_000 : lic.pollDue(pending, now))) {
      const result = await lic.getUnlock({ baseUrl: PROXY_URL, code: pending.code, season: seasonOf(await loadFlags()) });
      const { pending: next, done } = lic.advancePending(pending, result, Date.now());
      if (done === "paid") await onPaid(result.token, pending.code);
      else if (done) {
        if (done !== "abandoned") await chrome.storage.local.set({ [lic.UNLOCK_ERROR_KEY]: { kind: done } });
        await chrome.storage.local.remove(lic.PENDING_KEY);
      } else await chrome.storage.local.set({ [lic.PENDING_KEY]: { ...next, lastPoll: now } });
    }
    await syncPollAlarm();
    return licenseStatus();
  });
}

// Opens Stripe's page in a new tab. The code is made here, kept here and only ever sent to the proxy.
function startCheckout(lang) {
  return locked("license", async () => {
    const flags = await currentFlags();
    if (!flags.pay) return { ok: false, reason: "pay_off" };
    const { [lic.PENDING_KEY]: existing } = await chrome.storage.local.get(lic.PENDING_KEY);
    const code = existing?.code ?? lic.generateCode();
    const res = await lic.postCheckout({ baseUrl: PROXY_URL, code, lang });
    if (!res.ok) return res;
    await chrome.storage.local.set({ [lic.PENDING_KEY]: lic.newPending(code), [lic.CODE_KEY]: code });
    await chrome.storage.local.remove(lic.UNLOCK_ERROR_KEY);
    await chrome.tabs.create({ url: res.url });
    await syncPollAlarm();
    return { ok: true };
  });
}

// "Já pagou? Introduza o código": a code from the recovery email, or one shown in Settings on another browser.
function redeemCode(input) {
  return locked("license", async () => {
    const code = lic.normalizeCode(input);
    if (!code) return { kind: "bad_code" };
    const res = await lic.getUnlock({ baseUrl: PROXY_URL, code, season: seasonOf(await currentFlags()) });
    if (res.kind === "paid") await onPaid(res.token, code);
    else if (res.kind === "pending") {
      await chrome.storage.local.set({ [lic.PENDING_KEY]: { ...lic.newPending(code), sawPending: true }, [lic.CODE_KEY]: code });
      await chrome.storage.local.remove(lic.UNLOCK_ERROR_KEY);
      await syncPollAlarm();
    }
    return { kind: res.kind };
  });
}

async function recoverByEmail(email, lang) {
  const res = await lic.postRecover({ baseUrl: PROXY_URL, email, lang });
  if (res.ok) await recordEvent("recovery_requested", {});
  return res;
}

async function answerWouldPay(answer) {
  const season = seasonOf(await loadFlags());
  const { wouldPay = {} } = await chrome.storage.local.get("wouldPay");
  await chrome.storage.local.set({ wouldPay: { ...wouldPay, [season]: true } });
  await recordEvent("would_pay", { answer: answer === true });
}

// ---------- Alarms ----------

async function ensureAlarm(name, options) {
  if (!(await chrome.alarms.get(name))) chrome.alarms.create(name, options);
}

async function syncAlarms() {
  await ensureAlarm("events", { delayInMinutes: 1, periodInMinutes: 60 });
  if (await byok.isEnabled()) await ensureAlarm("nifQueue", { delayInMinutes: 1, periodInMinutes: 1 });
  else chrome.alarms.clear("nifQueue");
  await syncPollAlarm();
  await scheduleRetry();
}

chrome.alarms.onAlarm.addListener((a) => {
  if (a.name === "merchantRetry") retryWaiting();
  else if (a.name === "events") flushEvents();
  else if (a.name === "nifQueue") byok.processNifQueue(notifyMerchant);
  else if (a.name === "licensePoll") pollUnlock();
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && "byok" in changes) syncAlarms();
});

syncAlarms();

// ---------- Messages from the portal page and the options page ----------

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (sender.id !== chrome.runtime.id) return;
  if (msg.type === "decide" && sender.tab) {
    decide(msg.payload, sender.tab.id).then(reply);
    return true;
  }
  if (msg.type === "flags") {
    currentFlags().then((flags) => reply({ flags }));
    return true;
  }
  if (msg.type === "event" && sender.tab) {
    recordEvent(msg.name, msg.data ?? {}).then(() => reply({}));
    return true;
  }
  if (msg.type === "status") {
    Promise.all([byok.isEnabled(), byok.status(), loadFlags()]).then(([enabled, k, flags]) => reply({ byok: enabled, ...k, flags }));
    return true;
  }
  if (msg.type === "license-status") {
    licenseStatus().then(reply);
    return true;
  }
  if (msg.type === "license-claim" && sender.tab) {
    claimFreeFill(String(msg.id), msg.autoAllowed !== false).then(reply);
    return true;
  }
  if (msg.type === "license-poll") {
    pollUnlock({ soon: true }).then(reply);
    return true;
  }
  if (msg.type === "checkout" && sender.tab) {
    startCheckout(msg.lang).then(reply);
    return true;
  }
  if (msg.type === "redeem") {
    redeemCode(msg.code).then(reply);
    return true;
  }
  if (msg.type === "recover") {
    recoverByEmail(msg.email, msg.lang).then(reply);
    return true;
  }
  if (msg.type === "would-pay" && sender.tab) {
    answerWouldPay(msg.answer).then(() => reply({}));
    return true;
  }
  if (msg.type === "open-options") chrome.runtime.openOptionsPage();
});
