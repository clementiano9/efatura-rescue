import { describe, expect, test } from "bun:test";
import { CATEGORIES } from "../extension/lib/logic.js";
import { evaluatePage } from "../extension/lib/pagecheck.js";

const goodButtons = () => Object.entries(CATEGORIES).map(([value, c]: any) => ({ value, title: c.title }));
const good = () => ({
  hasTable: true,
  hasLengthSelect: true,
  rows: [{ id: "documento_1", cells: 6 }, { id: "documento_22", cells: 6 }],
  buttons: goodButtons(),
});

describe("page check", () => {
  test("the expected page passes", () => {
    expect(evaluatePage(good(), CATEGORIES)).toEqual({ ok: true, empty: false });
  });

  test("an empty list passes as empty", () => {
    expect(evaluatePage({ ...good(), rows: [{ id: "", cells: 1 }], buttons: null }, CATEGORIES)).toEqual({ ok: true, empty: true });
    expect(evaluatePage({ ...good(), rows: [], buttons: null }, CATEGORIES)).toEqual({ ok: true, empty: true });
  });

  test("no table or no length selector fails", () => {
    expect(evaluatePage({ ...good(), hasTable: false }, CATEGORIES).reason).toBe("no_table");
    expect(evaluatePage({ ...good(), hasLengthSelect: false }, CATEGORIES).reason).toBe("no_length_select");
    expect(evaluatePage(null, CATEGORIES).ok).toBe(false);
  });

  test("a row with a new id format or too few cells fails", () => {
    expect(evaluatePage({ ...good(), rows: [{ id: "doc_1", cells: 6 }] }, CATEGORIES).reason).toBe("bad_rows");
    expect(evaluatePage({ ...good(), rows: [{ id: "documento_1", cells: 5 }] }, CATEGORIES).reason).toBe("bad_rows");
    expect(evaluatePage({ ...good(), rows: [{ id: "documento_1x", cells: 6 }] }, CATEGORIES).reason).toBe("bad_rows");
  });

  test("a missing or relabelled category button fails", () => {
    const missing = goodButtons().filter((b) => b.value !== "C99");
    expect(evaluatePage({ ...good(), buttons: missing }, CATEGORIES)).toMatchObject({ ok: false, reason: "missing_buttons", detail: "C99" });
    const relabelled = goodButtons().map((b) => (b.value === "C05" ? { ...b, title: "Saúde e bem-estar" } : b));
    expect(evaluatePage({ ...good(), buttons: relabelled }, CATEGORIES)).toMatchObject({ ok: false, reason: "button_title", detail: "C05" });
    expect(evaluatePage({ ...good(), buttons: null }, CATEGORIES).reason).toBe("missing_buttons");
  });

  test("a button without a title fails", () => {
    const untitled = goodButtons().map((b) => (b.value === "C01" ? { ...b, title: null } : b));
    expect(evaluatePage({ ...good(), buttons: untitled }, CATEGORIES).reason).toBe("button_title");
  });
});
