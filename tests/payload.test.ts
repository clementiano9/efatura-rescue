import { describe, expect, test } from "bun:test";
import { PAYLOAD_KEYS, buildPayload, buildState, checkPayload, fromPortalLines, guardAnswer, jevRequest, ALL_CODES } from "../extension/lib/logic.js";

describe("amount guard", () => {
  const gym = { caes: ["93130"] };
  const single = { v: 1, nif: "500000001", vatShares: { "23": 1 }, exempt: false, history: {} };
  const auto = (code: string) => ({ code, confidence: 0.98, action: "auto" });

  test("a specific category is not filled in for a single-rate invoice at a merchant that also sells goods", () => {
    expect(guardAnswer(auto("C11"), single, gym).action).toBe("ask");
  });
  test("Outros is still filled in", () => {
    expect(guardAnswer(auto("C99"), single, gym).action).toBe("auto");
  });
  test("a mixed VAT rate or a service-only merchant is untouched", () => {
    expect(guardAnswer(auto("C11"), { ...single, vatShares: { "6": 0.5, "23": 0.5 } }, gym).action).toBe("auto");
    expect(guardAnswer(auto("C04"), single, { caes: ["96021"] }).action).toBe("auto");
  });
});

const sample = await Bun.file(`${import.meta.dir}/../sample-data/efatura_adquirente.json`).json();
const invoices = sample.linhas.map((s: any) => ({
  id: s.idDocumento,
  nif: String(s.nifEmitente),
  merchant: s.nomeEmitente,
  docType: s.tipoDocumento,
  date: s.dataEmissaoDocumento,
  total: s.valorTotal,
  vat: s.valorIva,
  lines: fromPortalLines(s.linhas),
}));

const sum = (o: Record<string, number>) => Object.values(o).reduce((a, b) => a + b, 0);

describe("decide payload", () => {
  test.each(invoices.map((i: any) => [i.merchant, i]))("%s: only allowed keys, shares sum to 1", (_name, inv: any) => {
    const p = buildPayload(inv, ["C03", "C03", "C99"]);
    expect(Object.keys(p).sort()).toEqual([...PAYLOAD_KEYS].sort());
    expect(checkPayload(p)).toBeNull();
    expect(sum(p.vatShares!)).toBeCloseTo(1, 9);
    expect(p.history).toEqual({ C03: 2, C99: 1 });
  });

  test("carries no amounts, invoice IDs, dates or names", () => {
    for (const inv of invoices) {
      const text = JSON.stringify(buildPayload(inv, ["C05"]));
      for (const leak of [inv.id, inv.date, inv.merchant, `"total"`, `"vat"`, `"base"`, `"id"`]) expect(text).not.toContain(String(leak));
      for (const v of Object.values(buildPayload(inv).vatShares!)) expect(v).toBeLessThanOrEqual(1);
    }
  });

  test("uneven rounding still sums to 1", () => {
    const lines = [{ rate: 6, base: 1 }, { rate: 13, base: 1 }, { rate: 23, base: 1 }];
    expect(sum(buildPayload({ nif: "123456789", lines }).vatShares!)).toBeCloseTo(1, 9);
  });

  test("missing VAT lines give null shares", () => {
    const p = buildPayload({ nif: "123456789", lines: null });
    expect(p.vatShares).toBeNull();
    expect(checkPayload(p)).toBeNull();
  });

  test("unknown or malformed fields are rejected", () => {
    const ok = buildPayload(invoices[0]);
    expect(checkPayload({ ...ok, total: 3179 })).toBe("unknown field: total");
    expect(checkPayload({ ...ok, installId: "x" })).toBe("unknown field: installId");
    expect(checkPayload({ ...ok, nif: "12345" })).not.toBeNull();
    expect(checkPayload({ ...ok, vatShares: { "23": 0.5 } })).not.toBeNull();
    expect(checkPayload({ ...ok, history: { C03: 1.5 } })).not.toBeNull();
    expect(checkPayload({ ...ok, history: { X1: 1 } })).not.toBeNull();
  });

  test("Jev state has no euro amounts", () => {
    for (const inv of invoices) {
      const { state } = jevRequest(buildPayload(inv, ["C11"]), { caes: ["93130"], activity: "Ginásio" }, ALL_CODES);
      expect(state).not.toContain("€");
      expect(state).not.toContain(inv.merchant);
    }
    expect(buildState(buildPayload(invoices[0]), {})).toContain("Merchant activities (CAE): unknown");
  });

  test("a person's registered name is not sent for individual NIFs, but a company's is", () => {
    const base = buildPayload(invoices[0]);
    const m = { name: "MARIA SILVA", caes: ["96020"] };
    expect(buildState({ ...base, nif: "123456789" }, m)).not.toContain("MARIA SILVA");
    expect(buildState({ ...base, nif: "299999999" }, m)).not.toContain("MARIA SILVA");
    expect(buildState({ ...base, nif: "509999999" }, m)).toContain("MARIA SILVA");
  });
});
