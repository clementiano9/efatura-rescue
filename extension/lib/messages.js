import { has, t } from "./i18n.js";

export const msg = (key, lang) => t(key, {}, lang);

export const errorMessage = (reason, lang) => t(has(`error_${reason}`) ? `error_${reason}` : "error_bad_response", {}, lang);

export function flagMessage(flags, lang) {
  const m = flags?.message;
  if (!m) return null;
  return m[lang] ?? m[lang === "pt" ? "en" : "pt"] ?? null;
}
