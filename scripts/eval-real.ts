import { Glob } from "bun";
import { buildPayload } from "../extension/lib/logic.js";
import { decide } from "../demo/jev.ts";

// bun --env-file=demo/.env scripts/eval-real.ts
// Reads sample-data/real/*.json written by scripts/capture-labelled.js. Same path as `demo/eval.ts --hint --history`.
const DIR = `${import.meta.dir}/../sample-data/real`;
const BATCH = 5;

type Row = { merchantNif: string; vatShares: Record<string, number> | null; exempt: boolean; label: string };

const rows: Row[] = [];
for await (const f of new Glob("*.json").scan(DIR)) {
  const data = await Bun.file(`${DIR}/${f}`).json();
  rows.push(...(Array.isArray(data) ? data : data.rows));
}
if (!rows.length) {
  console.error(`No rows found in ${DIR}/*.json. Run scripts/capture-labelled.js in the portal first.`);
  process.exit(1);
}

// decide() builds its payload from invoice lines, so rebuild lines whose shares round back to the stored ones.
function toInvoice(r: Row, i: number) {
  const lines = r.vatShares ? Object.entries(r.vatShares).map(([rate, s]) => ({ rate: Number(rate), base: Math.round(s * 10000), exempt: r.exempt && rate === "0" })) : null;
  const inv = { id: `real-${i}`, nif: r.merchantNif, lines, expected: r.label };
  const p = buildPayload(inv);
  return JSON.stringify(p.vatShares) === JSON.stringify(r.vatShares) && p.exempt === r.exempt ? inv : null;
}

const invoices = rows.map(toInvoice);
const unusable = invoices.filter((i) => !i).length;
const items = invoices.filter(Boolean).map((inv: any) => ({ inv, r: null as any }));

async function inBatches<T>(list: T[], fn: (x: T) => Promise<void>) {
  for (let i = 0; i < list.length; i += BATCH) await Promise.all(list.slice(i, i + BATCH).map(fn));
}

await inBatches(items, async (it) => void (it.r = await decide(it.inv, "hint")));

for (const it of items) {
  if (it.r.action !== "ask") continue;
  const history = items.filter((o) => o !== it && o.inv.nif === it.inv.nif && o.r.action === "auto").map((o) => o.r.code);
  if (history.length) it.pending = history;
}
await inBatches(items.filter((it: any) => it.pending), async (it: any) => void (it.r = { ...(await decide(it.inv, "hint", it.pending)), withHistory: true }));

let right = 0, wrongAuto = 0, extraAmber = 0, amber = 0, errors = 0;
const perLabel: Record<string, { n: number; right: number }> = {};
for (const { inv, r } of items) {
  const ok = r.code === inv.expected;
  right += ok ? 1 : 0;
  if (r.source === "none") errors++;
  if (!ok && r.action === "auto") wrongAuto++;
  if (r.action === "ask") {
    amber++;
    if (ok) extraAmber++;
  }
  const l = (perLabel[inv.expected] ??= { n: 0, right: 0 });
  l.n++;
  l.right += ok ? 1 : 0;
}

const pct = (a: number, b: number) => (b ? `${((100 * a) / b).toFixed(1)}%` : "n/a");
console.log(`Rows ${rows.length}, usable ${items.length}${unusable ? `, unusable ${unusable}` : ""}, merchants ${new Set(items.map((i) => i.inv.nif)).size}`);
console.log(`Accuracy (best guess equals label): ${right}/${items.length} ${pct(right, items.length)}`);
console.log(`Wrong and filled in without asking: ${wrongAuto} (${pct(wrongAuto, items.length)})`);
console.log(`Amber: ${amber}. Extra ambers (best guess was right but still asked): ${extraAmber}`);
if (errors) console.log(`Rows with no Jev answer (counted as wrong, amber): ${errors}`);
for (const [code, l] of Object.entries(perLabel).sort()) console.log(`  ${code}: ${l.right}/${l.n}`);
