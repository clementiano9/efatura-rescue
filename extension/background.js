import * as byok from "./lib/byok.js";
import { applyEvent, completedDays, dailyBody, emptyState, isEmpty, pruneDays, utcDay } from "./lib/events.js";
import { DEFAULT_FLAGS, RETRY_MIN, getFlags, postDecide, postEvents } from "./lib/proxy.js";

const PROXY_URL = "https://efatura-rescue-proxy.fly.dev";

const FLAGS_TTL_MS = 5 * 60_000;
const WAIT_MAX_AGE_MS = 30 * 60_000;
const WAIT_MAX_ATTEMPTS = 6;
const RETRIES_PER_ALARM = 5;
const BLOCKING = new Set(["install_cap", "global_cap", "disabled"]);

try {
  chrome.runtime.setUninstallURL(`${PROXY_URL}/v1/uninstall`);
} catch {}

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
});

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
      const res = await postDecide({ baseUrl: PROXY_URL, installId: await installId(), payload: w.payload, prevFlags: flags });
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
    return { ...res, flags: prevFlags };
  }

  const res = await postDecide({ baseUrl: PROXY_URL, installId: await installId(), payload, prevFlags });
  await saveFlags(res.flags);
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
    const { eventState } = await chrome.storage.local.get("eventState");
    if (!eventState) return;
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

// ---------- Alarms ----------

async function ensureAlarm(name, options) {
  if (!(await chrome.alarms.get(name))) chrome.alarms.create(name, options);
}

async function syncAlarms() {
  await ensureAlarm("events", { delayInMinutes: 1, periodInMinutes: 60 });
  if (await byok.isEnabled()) await ensureAlarm("nifQueue", { delayInMinutes: 1, periodInMinutes: 1 });
  else chrome.alarms.clear("nifQueue");
  await scheduleRetry();
}

chrome.alarms.onAlarm.addListener((a) => {
  if (a.name === "merchantRetry") retryWaiting();
  else if (a.name === "events") flushEvents();
  else if (a.name === "nifQueue") byok.processNifQueue(notifyMerchant);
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
  if (msg.type === "open-options") chrome.runtime.openOptionsPage();
});
