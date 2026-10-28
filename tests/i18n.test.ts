import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CATEGORIES } from "../extension/lib/logic.js";
import { has, money, normalizeLang, t } from "../extension/lib/i18n.js";
import { errorMessage, msg } from "../extension/lib/messages.js";

const ext = join(import.meta.dir, "..", "extension");
const read = (f: string) => readFileSync(join(ext, f), "utf8");
const locale = (dir: string): Record<string, { message: string }> => JSON.parse(read(`_locales/${dir}/messages.json`));
const pt = locale("pt_PT");
const en = locale("en");
const placeholders = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

describe("locale files", () => {
  test("both languages have the same keys", () => {
    expect(Object.keys(pt).sort()).toEqual(Object.keys(en).sort());
  });

  test("no value is empty and Chrome accepts every key and message", () => {
    const lower = new Set<string>();
    for (const [lang, dict] of Object.entries({ pt, en })) {
      for (const [key, value] of Object.entries(dict)) {
        expect(key).toMatch(/^[A-Za-z0-9_]+$/);
        expect(value.message?.trim().length, `${lang}.${key}`).toBeGreaterThan(0);
        expect(value.message, `${lang}.${key} uses $, which Chrome reads as a placeholder`).not.toContain("$");
        if (lang === "pt") {
          expect(lower.has(key.toLowerCase())).toBe(false);
          lower.add(key.toLowerCase());
        }
      }
    }
  });

  test("placeholders match across languages", () => {
    for (const key of Object.keys(pt)) expect(placeholders(pt[key].message), key).toEqual(placeholders(en[key].message));
  });

  test("the manifest's name and description fit the Web Store limits", () => {
    for (const dict of [pt, en]) {
      expect(dict.name.message).toBe("e-Fatura Rescue");
      expect(dict.description.message.length).toBeLessThanOrEqual(132);
    }
    expect(pt.description.message.startsWith("e-Fatura Rescue: classifica as faturas pendentes por si.")).toBe(true);
  });

  test("Portuguese stays European, not Brazilian", () => {
    const text = Object.values(pt).map((v) => v.message).join("\n");
    for (const word of ["arquivo", "tela", "usuário", "você", "clicar", "fatura eletrônica", "registro", "ônibus", "trem", "time"]) {
      expect(text.toLowerCase(), word).not.toMatch(new RegExp(`\\b${word}\\b`));
    }
  });
});

describe("keys used by the extension", () => {
  const sources = ["content.js", "options.js", "options.html", "manifest.json", "lib/messages.js"].map(read).join("\n");

  test("every literal key exists", () => {
    const used = new Set<string>();
    for (const re of [/\bt\(\s*["'](\w+)["']/g, /\bmsg\(\s*["'](\w+)["']/g, /data-i18n="(\w+)"/g, /__MSG_(\w+)__/g]) {
      for (const m of sources.matchAll(re)) used.add(m[1]);
    }
    expect(used.size).toBeGreaterThan(30);
    for (const key of used) expect(Object.hasOwn(pt, key), key).toBe(true);
  });

  test("every category has a reason in both languages, and the English one is the sentence sent to Jev", () => {
    for (const [code, c] of Object.entries(CATEGORIES as Record<string, { reason: string }>)) {
      expect(pt[`reason_${code}`]?.message, code).toBeTruthy();
      expect(en[`reason_${code}`]?.message).toBe(c.reason);
    }
  });

  test("every proxy failure reason has a message", () => {
    const limited = ["pass", "budget", "install", "network", "queue"].map((l) => `limited_${l}`);
    for (const reason of ["network", "install_cap", "global_cap", "rate_limited", "bad_pass", "upstream", "disabled", "bad_response", ...limited]) expect(has(`error_${reason}`), reason).toBe(true);
    expect(errorMessage("unknown", "pt")).toBe(pt.error_bad_response.message);
    expect(errorMessage("network", "en")).toBe(en.error_network.message);
  });
});

describe("t()", () => {
  test("defaults to Portuguese and fills placeholders", () => {
    expect(normalizeLang(undefined)).toBe("pt");
    expect(normalizeLang("fr")).toBe("pt");
    expect(msg("portal_changed")).toBe("O portal mudou; está a caminho uma atualização.");
    expect(t("panel_pending", { n: 12 }, "pt")).toBe("12 pendentes");
    expect(t("row_use", { name: "Restauração" }, "en")).toBe("Use Restauração");
    expect(t("no_such_key")).toBe("no_such_key");
  });

  test("formats euros per language", () => {
    expect(money(12.3, "en")).toBe("€12.30");
    expect(money(12.3, "pt").replace(/\s/g, " ")).toBe("12,30 €");
  });
});
