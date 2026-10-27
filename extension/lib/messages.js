const MESSAGES = {
  portalChanged: {
    pt: "O portal mudou; está a caminho uma atualização.",
    en: "The portal changed; an update is on its way.",
  },
  serviceOff: {
    pt: "O serviço está desligado por agora. Escolha as categorias manualmente.",
    en: "The service is switched off for now. Pick the categories yourself.",
  },
  network: {
    pt: "Não foi possível contactar o serviço. Escolha a categoria manualmente.",
    en: "Could not reach the service. Pick the category yourself.",
  },
  install_cap: {
    pt: "Atingiu o limite diário de pedidos. Escolha a categoria manualmente ou volte amanhã.",
    en: "You reached today's limit. Pick the category yourself or come back tomorrow.",
  },
  global_cap: {
    pt: "O serviço atingiu o limite diário. Escolha a categoria manualmente.",
    en: "The service reached its daily limit. Pick the category yourself.",
  },
  upstream: {
    pt: "O serviço está com problemas. Escolha a categoria manualmente.",
    en: "The service is having trouble. Pick the category yourself.",
  },
  disabled: {
    pt: "O serviço está desligado por agora. Escolha a categoria manualmente.",
    en: "The service is switched off for now. Pick the category yourself.",
  },
  bad_response: {
    pt: "Resposta inesperada do serviço. Escolha a categoria manualmente.",
    en: "Unexpected answer from the service. Pick the category yourself.",
  },
  merchantPending: {
    pt: "A procurar o comerciante; vamos tentar de novo.",
    en: "Looking up the merchant; will retry.",
  },
  mismatch: {
    pt: "O botão desta categoria não foi encontrado ou mudou; não foi premido.",
    en: "The button for this category was not found or changed; not pressed.",
  },
  byokMissing: {
    pt: "As suas chaves próprias estão em falta. Abra as Definições.",
    en: "Your own keys are missing. Open Settings.",
  },
};

export const pickLang = (locale) => (String(locale ?? "").toLowerCase().startsWith("pt") ? "pt" : "en");

export function msg(key, lang = "en") {
  const entry = MESSAGES[key] ?? MESSAGES.bad_response;
  return entry[lang] ?? entry.en;
}

export const errorMessage = (reason, lang) => msg(Object.hasOwn(MESSAGES, reason) ? reason : "bad_response", lang);

export function flagMessage(flags, lang) {
  const m = flags?.message;
  if (!m) return null;
  return m[lang] ?? m[lang === "pt" ? "en" : "pt"] ?? null;
}
