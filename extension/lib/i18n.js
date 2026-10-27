export const LANGS = { pt: "pt_PT", en: "en" };
export const DEFAULT_LANG = "pt";

const load = async (dir) => (await fetch(new URL(`../_locales/${dir}/messages.json`, import.meta.url))).json();
const STRINGS = Object.fromEntries(await Promise.all(Object.entries(LANGS).map(async ([lang, dir]) => [lang, await load(dir)])));

export let lang = DEFAULT_LANG;

export const normalizeLang = (value) => (Object.hasOwn(LANGS, value) ? value : DEFAULT_LANG);

export function setLang(value) {
  lang = normalizeLang(value);
  return lang;
}

export async function loadLang() {
  const { lang: stored } = await chrome.storage.local.get("lang");
  return setLang(stored);
}

export const has = (key) => Object.hasOwn(STRINGS[DEFAULT_LANG], key);

export function t(key, vars = {}, as = lang) {
  const text = STRINGS[as]?.[key]?.message ?? STRINGS[DEFAULT_LANG][key]?.message ?? key;
  return text.replace(/\{(\w+)\}/g, (m, name) => (Object.hasOwn(vars, name) ? String(vars[name]) : m));
}

export const money = (amount, as = lang) =>
  new Intl.NumberFormat(as === "pt" ? "pt-PT" : "en-IE", { style: "currency", currency: "EUR" }).format(amount);
