// Paste into the browser console on https://faturas.portaldasfinancas.gov.pt (logged in, any page of the site).
// Reads your already-classified invoices through the portal's own JSON/HTML endpoints, with your session cookie.
// Downloads one file, efatura-labelled.json, with rows { merchantNif, vatShares, exempt, label, labelSource }.
// Not kept: your NIF, invoice IDs, dates, amounts, invoice numbers, names. Only requests to this origin are made.
(async () => {
  const STATES = ["R"];
  const LIST_GAP_MS = 8000;
  const DETAIL_GAP_MS = 1500;
  const CODE = /^C(0[1-9]|1[0-5]|99)$/;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const iso = (d) => d.toISOString().slice(0, 10);

  function vatShares(lines) {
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

  const fromPortalLines = (linhas) =>
    linhas.map((l) => ({ rate: l.taxaIva / 100, base: l.valorBaseTributavel, exempt: l.tipoTaxaIva === "ISE" }));

  if (typeof module !== "undefined" && module.exports) {
    module.exports = { vatShares, fromPortalLines };
    return;
  }

  if (location.origin !== "https://faturas.portaldasfinancas.gov.pt") throw new Error("Open faturas.portaldasfinancas.gov.pt first.");

  const thisYear = new Date().getFullYear();
  const from = Number(prompt("First year to read", String(thisYear - 1)));
  const to = Number(prompt("Last year to read", String(thisYear)));
  if (!(from >= 2014 && to >= from && to <= thisYear)) throw new Error("Bad years.");

  async function get(path, params) {
    const res = await fetch(path + (params ? "?" + new URLSearchParams(params) : ""), {
      credentials: "same-origin",
      headers: { "X-Requested-With": "XMLHttpRequest" },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status} on ${path}`);
    return res.text();
  }

  async function listRange(state, a, b) {
    const text = await get("/json/obterDocumentosAdquirente.action", {
      dataInicioFilter: iso(a),
      dataFimFilter: iso(b),
      ambitoAquisicaoFilter: "",
      estadoDocumentoFilter: state,
    });
    if (text.trimStart().startsWith("<")) throw new Error("Got HTML instead of JSON: the session probably expired. Log in again.");
    const data = JSON.parse(text);
    if (data.success === false) throw new Error("The portal answered success=false.");
    const rows = data.linhas ?? [];
    const total = data.totalElementos ?? rows.length;
    if (rows.length >= total) return rows;
    const days = Math.round((b - a) / 864e5);
    if (days < 1) throw new Error(`One day returned ${rows.length} of ${total} invoices; cannot split further.`);
    const mid = new Date(a.getTime() + Math.floor(days / 2) * 864e5);
    await sleep(LIST_GAP_MS);
    const left = await listRange(state, a, mid);
    await sleep(LIST_GAP_MS);
    const right = await listRange(state, new Date(mid.getTime() + 864e5), b);
    return [...left, ...right];
  }

  function readArray(html, name) {
    const at = html.indexOf(name);
    if (at < 0) return null;
    const start = html.indexOf("[", at);
    let depth = 0, inStr = false;
    for (let i = start; i < html.length; i++) {
      const c = html[i];
      if (inStr) {
        if (c === "\\") i++;
        else if (c === '"') inStr = false;
      } else if (c === '"') inStr = true;
      else if (c === "[") depth++;
      else if (c === "]" && --depth === 0) return JSON.parse(html.slice(start, i + 1));
    }
    return null;
  }

  function sectorFromDetail(html) {
    const doc = new DOMParser().parseFromString(html, "text/html");
    const options = [...doc.querySelectorAll("select#ambitoAquisicao option")];
    const picked = options.find((o) => o.hasAttribute("selected"))?.getAttribute("value");
    if (CODE.test(picked ?? "")) return picked;
    const desc = doc.querySelector("#ambitoAquisicaoDesc")?.textContent.replace(/\s+/g, " ").trim();
    const byText = desc && options.find((o) => o.textContent.replace(/\s+/g, " ").trim() === desc)?.getAttribute("value");
    return CODE.test(byText ?? "") ? byText : null;
  }

  const rows = [];
  const skipped = { noLabel: 0, noLines: 0 };
  let stopped = null;

  try {
    const listed = new Map();
    for (const state of STATES) {
      for (let y = from; y <= to; y++) {
        const end = y === thisYear ? new Date() : new Date(Date.UTC(y, 11, 31));
        for (const d of await listRange(state, new Date(Date.UTC(y, 0, 1)), end)) listed.set(d.idDocumento, d);
        await sleep(LIST_GAP_MS);
      }
    }
    console.log(`Found ${listed.size} invoices. Reading the detail page of each (about ${Math.ceil((listed.size * DETAIL_GAP_MS) / 60000)} min).`);

    let n = 0;
    for (const d of listed.values()) {
      const merchantNif = String(d.nifEmitente ?? "");
      const html = await get("/detalheDocumentoAdquirente.action", { idDocumento: d.idDocumento, dataEmissaoDocumento: d.dataEmissaoDocumento });
      const detailSector = sectorFromDetail(html);
      const listSector = CODE.test(d.actividadeEmitente ?? "") ? d.actividadeEmitente : null;
      const label = detailSector ?? listSector;
      const linhas = readArray(html, "dadosLinhasDocumento");

      if (!/^\d{9}$/.test(merchantNif) || !label) skipped.noLabel++;
      else if (!linhas?.length) skipped.noLines++;
      else {
        const lines = fromPortalLines(linhas);
        rows.push({
          merchantNif,
          vatShares: vatShares(lines),
          exempt: lines.some((l) => l.exempt),
          label,
          labelSource: detailSector ? "detail" : "list",
        });
      }
      if (++n % 25 === 0) console.log(`${n}/${listed.size}`);
      await sleep(DETAIL_GAP_MS);
    }
  } catch (e) {
    stopped = e.message;
    console.error("Stopped:", stopped);
  }

  if (!rows.length) {
    console.warn("Nothing to save.", skipped);
    return;
  }
  const blob = new Blob([JSON.stringify({ capturedWith: "capture-labelled.js", complete: !stopped, stoppedBecause: stopped, skipped, rows }, null, 1)], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = stopped ? "efatura-labelled-partial.json" : "efatura-labelled.json";
  a.click();
  console.log(`Saved ${rows.length} rows${stopped ? " (partial)" : ""}. Skipped`, skipped, ". Move the file to sample-data/real/.");
})();
