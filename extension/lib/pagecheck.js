// Fails closed: the extension fills nothing in unless the portal page still has the shape it was built against.
// snapshotPage reads the DOM; evaluatePage is pure so it can be tested without a browser.

export function snapshotPage(doc) {
  const table = doc.querySelector("#listaPendencias");
  const rows = [...(table?.tBodies[0]?.rows ?? [])].map((tr) => ({ id: tr.id, cells: tr.cells.length }));
  const first = table?.tBodies[0]?.querySelector('tr[id^="documento_"]');
  const buttons = first
    ? [...first.querySelectorAll(".selecaoSector button")].map((b) => ({ value: b.value, title: b.dataset.originalTitle?.trim() ?? null }))
    : null;
  return { hasTable: Boolean(table), rows, buttons, hasLengthSelect: Boolean(doc.querySelector('select[name="listaPendencias_length"]')) };
}

const ROW_ID = /^documento_\d+$/;
const MIN_CELLS = 6;

// Returns { ok: true, empty } or { ok: false, reason }. `categories` is CATEGORIES from lib/logic.js.
export function evaluatePage(snap, categories) {
  if (!snap?.hasTable) return { ok: false, reason: "no_table" };
  if (!snap.hasLengthSelect) return { ok: false, reason: "no_length_select" };

  const dataRows = snap.rows.filter((r) => r.cells > 1);
  if (!dataRows.length) return { ok: true, empty: true };
  const badRow = dataRows.find((r) => !ROW_ID.test(r.id) || r.cells < MIN_CELLS);
  if (badRow) return { ok: false, reason: "bad_rows" };

  if (!snap.buttons) return { ok: false, reason: "missing_buttons" };
  const titleByValue = new Map(snap.buttons.map((b) => [b.value, b.title]));
  for (const [code, { title }] of Object.entries(categories)) {
    if (!titleByValue.has(code)) return { ok: false, reason: "missing_buttons", detail: code };
    if (titleByValue.get(code) !== title) return { ok: false, reason: "button_title", detail: code };
  }
  return { ok: true, empty: false };
}
