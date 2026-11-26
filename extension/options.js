import { BYOK_ORIGINS } from "./lib/byok.js";
import { has, loadLang, setLang, t } from "./lib/i18n.js";

const $ = (id) => document.getElementById(id);
const keyFields = ["jevKey", "nifptKey"];
const note = (text) => { $("saved").textContent = text; };

function paint(lang) {
  document.documentElement.lang = lang === "pt" ? "pt-PT" : "en";
  document.querySelectorAll("[data-i18n]").forEach((el) => (el.textContent = t(el.dataset.i18n)));
  $("lang").value = lang;
  paintPass();
}

const ask = (message) => chrome.runtime.sendMessage(message).catch(() => null);
const unlockText = (kind) => t(kind === "paid" ? "unlock_ok" : has(`unlock_${kind}`) ? `unlock_${kind}` : "unlock_error");

// The pass section shows when payments are on, or when there is already a pass or a payment waiting.
async function paintPass() {
  const s = await ask({ type: "license-status" });
  if (!s) return;
  $("pass").hidden = !(s.pay || s.paid || s.pending);
  const label = t("season_label", { season: s.season, year: Number(s.season) - 1 });
  const lines = [s.paid ? t("opt_pass_active", { label }) : s.pending?.sawPending ? t("opt_pass_pending", { label }) : t("opt_pass_free", { used: s.used, limit: s.limit })];
  if (s.error && !s.paid) lines.push(unlockText(s.error));
  if (s.code && (s.paid || s.pending)) lines.push(t("opt_pass_code", { code: s.code }));
  $("passStatus").textContent = lines.join(" ");
}

async function load() {
  paint(await loadLang());
  const stored = await chrome.storage.local.get([...keyFields, "sendEvents", "byok"]);
  keyFields.forEach((f) => ($(f).value = stored[f] ?? ""));
  $("sendEvents").checked = stored.sendEvents !== false;
  const byok = stored.byok === true && (await chrome.permissions.contains({ origins: BYOK_ORIGINS }));
  $("byok").checked = byok;
  $("keys").hidden = !byok;
  $("advanced").open = byok;
}

$("lang").addEventListener("change", async (ev) => {
  const lang = setLang(ev.target.value);
  await chrome.storage.local.set({ lang });
  paint(lang);
  note(t("opt_saved"));
});

$("sendEvents").addEventListener("change", async (ev) => {
  await chrome.storage.local.set({ sendEvents: ev.target.checked });
  note(t("opt_saved"));
});

$("byok").addEventListener("change", async (ev) => {
  const box = ev.target;
  if (box.checked) {
    const granted = await chrome.permissions.request({ origins: BYOK_ORIGINS });
    box.checked = granted;
    if (!granted) note(t("opt_access_denied"));
  } else {
    await chrome.permissions.remove({ origins: BYOK_ORIGINS });
  }
  await chrome.storage.local.set({ byok: box.checked });
  $("keys").hidden = !box.checked;
});

$("save").addEventListener("click", async () => {
  // Accept a pasted .env line ("TYPESAFE_API_KEY=sk-or-…") by keeping only what follows "=".
  const clean = (v) => v.trim().replace(/^[A-Z_]+=/, "").replace(/^["']|["']$/g, "");
  const values = Object.fromEntries(keyFields.map((f) => [f, clean($(f).value)]));
  await chrome.storage.local.set(values);
  // OpenRouter keys are sk-or-v1- + 64 hex; a short one is usually a copy that lost a character.
  const k = values.jevKey;
  const bad = k.startsWith("sk-or-") && !/^sk-or-v1-[0-9a-f]{64}$/.test(k);
  $("keysSaved").textContent = bad ? t("opt_key_incomplete", { n: k.length }) : t("opt_saved");
});

$("redeem").addEventListener("click", async () => {
  $("codeResult").textContent = "";
  const res = (await ask({ type: "redeem", code: $("code").value })) ?? { kind: "network" };
  $("codeResult").textContent = unlockText(res.kind);
  if (res.kind === "paid" || res.kind === "pending") $("code").value = "";
  paintPass();
});

// The email is sent once and not kept; the reply is the same whether or not a payment exists for it.
$("recover").addEventListener("click", async () => {
  $("recoverResult").textContent = "";
  const res = (await ask({ type: "recover", email: $("email").value.trim(), lang: $("lang").value })) ?? { ok: false, reason: "network" };
  $("recoverResult").textContent = res.ok ? t("opt_recover_sent") : res.reason === "bad_email" ? t("opt_recover_bad_email") : res.reason === "rate_limited" ? t("opt_recover_limited") : t("unlock_network");
  if (res.ok) $("email").value = "";
});

chrome.storage.onChanged.addListener((changes) => {
  if ("paidToken" in changes || "pendingUnlock" in changes || "unlockError" in changes) paintPass();
});

load();
