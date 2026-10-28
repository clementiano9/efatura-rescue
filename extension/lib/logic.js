// Shared by the extension, demo/server.ts and demo/eval.ts. Code builds the question, Jev decides, code gates.
// Invoice shape (stays in the browser): { id, nif, merchant, docType, date, total, vat, lines: [{ rate, base, vat, total, exempt, reason }] }
// Only buildPayload's output leaves the browser (see "Proxy API contract" in ARCHITECTURE.md).
// Money is in cents; rate is a percentage (6, 13, 23, 0).

// `title` is the portal button's data-original-title; content.js refuses to click when it doesn't match.
export const CATEGORIES = {
  C01: { name: "Reparação automóvel", title: "Manutenção e reparação de veículos automóveis", reason: "Car maintenance or repair at a garage, usually 23% VAT on parts and labour." },
  C02: { name: "Reparação motociclos", title: "Manutenção e reparação de motociclos, de suas peças e acessórios", reason: "Motorbike maintenance, repair, parts or accessories, at 23% VAT." },
  C03: { name: "Restauração", title: "Alojamento, restauração e similares", reason: "A meal or snack eaten on site at a café or restaurant: food at 13% VAT, often with a drink at 23%." },
  C04: { name: "Cabeleireiro", title: "Atividades de salões de cabeleireiro e institutos de beleza", reason: "A haircut or beauty treatment at a hairdresser, barber or beauty salon: a service at 23% VAT." },
  C05: { name: "Saúde", title: "Saúde", reason: "Health spending: medicine at 6% VAT, or a medical or dental act that is exempt from VAT (CIVA art. 9)." },
  C06: { name: "Educação", title: "Educação", reason: "Education or childcare fees, usually a VAT-exempt monthly fee from a school or crèche." },
  C07: { name: "Imóveis", title: "Imóveis", reason: "Rent or other costs for the home you live in, usually exempt from VAT." },
  C08: { name: "Lares", title: "Lares", reason: "Care home fees for an elderly or dependent person, exempt from VAT." },
  C09: { name: "Veterinário", title: "Atividades veterinárias", reason: "A vet consultation or treatment for a pet, at 23% VAT." },
  C10: { name: "Passe público", title: "Aquisição de passes mensais ou de bilhetes para utilização de transportes públicos coletivos", reason: "A monthly public transport pass or ticket, at 6% VAT." },
  C11: { name: "Ginásios", title: "Ginásios", reason: "A gym membership or class fee at a gym or fitness centre: a service at 23% VAT." },
  C12: { name: "Jornais", title: "Jornais e Revistas", reason: "A newspaper or magazine subscription, at 6% VAT." },
  C13: { name: "Livros", title: "Comércio a retalho de livros", reason: "Books bought from a bookshop, at 6% VAT." },
  C14: { name: "Artes", title: "Atividades artísticas e literárias", reason: "Tickets or fees for artistic or literary activities such as shows and concerts." },
  C15: { name: "Museus", title: "Atividades dos museus e monumentos históricos", reason: "Tickets to a museum or historic monument." },
  C99: { name: "Outros", title: "Outros", reason: "An ordinary shop purchase: groceries or bread to take away at 6%, or cosmetics, supplements, pet food or small items at 23%." },
};
export const ALL_CODES = Object.keys(CATEGORIES);

// CAE Rev.3 → categories an invoice from that activity can fall under.
export const CAE_TABLE = {
  "47111": { label: "Supermarket", cats: ["C99"] },
  "61100": { label: "Telecoms", cats: ["C99"] },
  "47730": { label: "Pharmacy", cats: ["C05", "C99"] },
  "86230": { label: "Dental practice", cats: ["C05"] },
  "47782": { label: "Optical goods retail", cats: ["C05", "C99"] },
  "10711": { label: "Bread and pastry making", cats: ["C99"] },
  "56107": { label: "Pastry shop and tea house", cats: ["C03", "C99"] },
  "56101": { label: "Traditional restaurant", cats: ["C03"] },
  "93130": { label: "Gym and fitness centre", cats: ["C11", "C99"] },
  "47640": { label: "Sports goods retail", cats: ["C99"] },
  "96021": { label: "Hairdresser and barber", cats: ["C04"] },
  "47750": { label: "Cosmetics retail", cats: ["C99"] },
  "75000": { label: "Veterinary activities", cats: ["C09"] },
  "47760": { label: "Pet shop, flowers and plants retail", cats: ["C99"] },
  "49310": { label: "Urban passenger transport", cats: ["C10"] },
  "88910": { label: "Childcare without accommodation (crèche)", cats: ["C06", "C99"] },
  "85100": { label: "Pre-school education", cats: ["C06"] },
  "58130": { label: "Newspaper publishing", cats: ["C12"] },
  "87301": { label: "Residential care for the elderly", cats: ["C08"] },
};

// Only valid when `caes` is the merchant's full list; with just the main CAE, offer ALL_CODES instead.
export function allowedCategories(caes) {
  const set = new Set();
  for (const cae of caes) (CAE_TABLE[cae]?.cats ?? ALL_CODES).forEach((c) => set.add(c));
  return [...set].sort();
}

// The portal's detail page and the sample data share this line shape.
export function fromPortalLines(linhas) {
  return linhas.map((l) => ({
    rate: l.taxaIva / 100,
    base: l.valorBaseTributavel,
    vat: l.valorIva,
    total: l.valorTotal,
    exempt: l.tipoTaxaIva === "ISE",
    reason: l.motivoIsencao,
  }));
}

export const PAYLOAD_VERSION = 1;
export const PAYLOAD_KEYS = ["v", "nif", "vatShares", "exempt", "history"];
export const MAX_HISTORY = 50;

// Share of the taxable base per VAT rate, rounded to 2 decimals; exempt lines count as rate "0".
// The rounding remainder goes to the largest share so the shares always sum to 1.
export function vatShares(lines) {
  if (!lines?.length) return null;
  const sums = {};
  for (const l of lines) {
    const rate = String(l.exempt ? 0 : l.rate);
    sums[rate] = (sums[rate] ?? 0) + Math.abs(l.base);
  }
  const total = Object.values(sums).reduce((a, b) => a + b, 0);
  if (!(total > 0)) return null;
  const shares = Object.fromEntries(Object.entries(sums).map(([r, b]) => [r, Math.round((b / total) * 100) / 100]));
  const top = Object.keys(shares).reduce((a, b) => (sums[b] > sums[a] ? b : a));
  const rest = Object.entries(shares).reduce((a, [r, s]) => (r === top ? a : a + s), 0);
  shares[top] = Math.round((1 - rest) * 100) / 100;
  return shares;
}

export function historyCounts(codes = []) {
  const counts = {};
  for (const code of codes) if (CATEGORIES[code]) counts[code] = Math.min(MAX_HISTORY, (counts[code] ?? 0) + 1);
  return counts;
}

// The request body for the proxy's POST /v1/decide: the merchant's NIF and the VAT-rate mix, nothing else.
// `historyCodes` are the codes of this merchant's invoices already settled in the run.
export function buildPayload(inv, historyCodes = []) {
  return {
    v: PAYLOAD_VERSION,
    nif: String(inv.nif),
    vatShares: vatShares(inv.lines),
    exempt: Boolean(inv.lines?.some((l) => l.exempt)),
    history: historyCounts(historyCodes),
  };
}

const isPlain = (o) => o !== null && typeof o === "object" && !Array.isArray(o);

// Returns null when the body is a valid /v1/decide request, otherwise the first problem found.
export function checkPayload(p) {
  if (!isPlain(p)) return "body must be an object";
  const extra = Object.keys(p).filter((k) => !PAYLOAD_KEYS.includes(k));
  if (extra.length) return `unknown field: ${extra[0]}`;
  if (p.v !== PAYLOAD_VERSION) return "v must be 1";
  if (typeof p.nif !== "string" || !/^\d{9}$/.test(p.nif)) return "nif must be 9 digits";
  if (typeof p.exempt !== "boolean") return "exempt must be a boolean";
  if (p.vatShares !== null) {
    if (!isPlain(p.vatShares)) return "vatShares must be an object or null";
    const entries = Object.entries(p.vatShares);
    if (!entries.length) return "vatShares must not be empty";
    for (const [rate, s] of entries) {
      if (!/^\d{1,2}$/.test(rate)) return `bad VAT rate: ${rate}`;
      if (typeof s !== "number" || s < 0 || s > 1) return `bad share for ${rate}`;
    }
    if (Math.abs(entries.reduce((a, [, s]) => a + s, 0) - 1) > 0.011) return "vatShares must sum to 1";
  }
  if (!isPlain(p.history)) return "history must be an object";
  for (const [code, n] of Object.entries(p.history)) {
    if (!CATEGORIES[code]) return `unknown category: ${code}`;
    if (!Number.isInteger(n) || n < 1 || n > MAX_HISTORY) return `bad count for ${code}`;
  }
  return null;
}

// `merchant` is what the proxy's nif.pt lookup returns: { name?, caes: [], activity? }. The invoice's own name is not used.
// NIFs starting 1-3 belong to individuals (sole traders), so their registered name is a person's name and is not sent.
// No date, amount or invoice ID is in the state, so every invoice with the same merchant and VAT mix shares one cache entry.
const isIndividualNif = (nif) => /^[123]/.test(String(nif ?? ""));

export function buildState(p, merchant = {}) {
  const caes = merchant.caes?.length
    ? merchant.caes.map((c) => `${c} ${CAE_TABLE[c]?.label ?? ""}`.trim()).join("; ")
    : "unknown";
  const shares = p.vatShares
    ? Object.entries(p.vatShares)
        .sort(([, a], [, b]) => b - a)
        .map(([rate, s]) => `- ${rate === "0" ? "exempt from VAT" : `${rate}% VAT`}: ${Math.round(s * 100)}%`)
    : ["- breakdown by VAT rate unavailable"];
  return [
    ...(merchant.name && !isIndividualNif(p.nif) ? [`Merchant's registered name: ${merchant.name}`] : []),
    `Merchant activities (CAE): ${caes}`,
    ...(merchant.activity ? [`Merchant's registered business description: ${merchant.activity}`] : []),
    `Share of the invoice's taxable base at each VAT rate (no item names or amounts are available):`,
    ...shares,
    ...(Object.keys(p.history ?? {}).length ? [historyLine(p.history)] : []),
  ].join("\n");
}

// Other invoices from the same merchant that were already settled, as evidence, not an instruction.
export function historyLine(history) {
  const parts = Object.entries(history).map(([code, n]) => `${n} as ${CATEGORIES[code].name}`);
  return `Other invoices from this merchant already classified: ${parts.join("; ")}`;
}

export function buildQuestions(allowed) {
  return {
    category: {
      type: "choice",
      instructions: "Which Portuguese IRS deduction category does this personal purchase belong to?",
      criteria: Object.fromEntries(allowed.map((c) => [c, CATEGORIES[c].reason])),
    },
  };
}

export const jevRequest = (payload, merchant, allowed) => ({ state: buildState(payload, merchant), model: "jev-latest", questions: buildQuestions(allowed) });

// A "needs receipt" noul was tried and scored 0.2–0.6 on every invoice, so only choice confidence gates.
export const GATE = { confidence: 0.8 };

export function readAnswer(answers) {
  const { choice, probabilities, confidence } = answers.category;
  return { code: choice, probabilities, confidence, action: confidence > GATE.confidence ? "auto" : "ask" };
}

// With no amounts sent, a single-rate invoice from a merchant that also sells ordinary goods looks the same
// whether it is a service or a small item, so a specific category is never filled in for it.
export function amountSensitive(payload, merchant = {}) {
  if (payload.exempt || Object.keys(payload.vatShares ?? {}).length !== 1) return false;
  return (merchant.caes ?? []).some((c) => {
    const cats = CAE_TABLE[c]?.cats ?? [];
    return cats.includes("C99") && cats.length > 1;
  });
}

export function guardAnswer(answer, payload, merchant) {
  if (answer.action === "auto" && answer.code !== "C99" && amountSensitive(payload, merchant)) return { ...answer, action: "ask", guarded: true };
  return answer;
}

// 2025 rules (Millennium bcp IRS guide). Pending invoices count for nothing until classified.
// C13–C15 are left out: their deduction rules aren't confirmed yet, so they add €0.
const RULES = {
  C99: { base: "total", rate: 0.35, group: "gerais", cap: 250 },
  C05: { base: "total", rate: 0.15, group: "saude", cap: 1000 },
  C06: { base: "total", rate: 0.3, group: "educacao", cap: 800 },
  C07: { base: "total", rate: 0.15, group: "imoveis", cap: 600 },
  C08: { base: "total", rate: 0.25, group: "lares", cap: 403.75 },
  C01: { base: "vat", rate: 0.15, group: "iva", cap: 250 },
  C02: { base: "vat", rate: 0.15, group: "iva", cap: 250 },
  C03: { base: "vat", rate: 0.15, group: "iva", cap: 250 },
  C04: { base: "vat", rate: 0.15, group: "iva", cap: 250 },
  C11: { base: "vat", rate: 0.3, group: "iva", cap: 250 },
  C09: { base: "vat", rate: 0.35, group: "iva", cap: 250 },
  C10: { base: "vat", rate: 1, group: "passe", cap: 250 },
  C12: { base: "vat", rate: 1, group: "iva", cap: 250 },
};

export function deduction(items) {
  const groups = {};
  for (const { inv, code } of items) {
    const r = RULES[code];
    if (!r) continue;
    const base = (r.base === "vat" ? inv.vat : inv.total) / 100;
    groups[r.group] = Math.min(r.cap, (groups[r.group] ?? 0) + base * r.rate);
  }
  return Object.values(groups).reduce((a, b) => a + b, 0);
}

// "63,37 €", "1.234,56 €" and (with page translation on) "€63.37" → cents.
export function parseEuro(text) {
  let s = String(text).replace(/[^\d,.-]/g, "");
  if (s.includes(",")) s = s.replace(/\./g, "").replace(",", ".");
  const n = parseFloat(s);
  return Number.isFinite(n) ? Math.round(n * 100) : 0;
}
