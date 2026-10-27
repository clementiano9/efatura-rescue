import { BYOK_ORIGINS } from "./lib/byok.js";
import { loadLang, setLang, t } from "./lib/i18n.js";

const $ = (id) => document.getElementById(id);
const keyFields = ["jevKey", "nifptKey"];
const note = (text) => { $("saved").textContent = text; };

function paint(lang) {
  document.documentElement.lang = lang === "pt" ? "pt-PT" : "en";
  document.querySelectorAll("[data-i18n]").forEach((el) => (el.textContent = t(el.dataset.i18n)));
  $("lang").value = lang;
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

load();
