// Runs on e-Fatura's "resolver pendências" page (and a local mock of it in the dev build).
// Checks the page still looks as expected, reads each pending row, fetches its VAT lines, asks the background worker for a decision,
// clicks the category button when the answer is confident, and leaves Submeter to the user.
(async () => {
  const lib = (name) => import(chrome.runtime.getURL(`lib/${name}.js`));
  const [L, P, M, I] = await Promise.all([lib("logic"), lib("pagecheck"), lib("messages"), lib("i18n")]);
  const lang = await I.loadLang();
  const t = I.t;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const send = (message) => chrome.runtime.sendMessage(message).catch(() => null);
  const entries = new Map(); // idDocumento → { inv, decision, status, code, note, autoFilled, autoCode, corrected }
  let started = false;
  let flags = (await send({ type: "flags" }))?.flags ?? { decide: true, autofill: true, message: null };
  // Season pass state from the background worker. Everything below that uses it does nothing while flags.pay is off.
  let license = { paid: false, pending: null, asked: false };
  let runDone = false;
  let askDone = false;
  let payFailed = false;
  let limitReported = false;
  let paywallReported = false;
  send({ type: "event", name: "portal_opened" });

  injectStyles();
  const panel = buildPanel();

  const table = await waitFor("#listaPendencias", 15_000);
  const check = table ? await waitForPage(10_000) : { ok: false, reason: "no_table" };
  const offMessage = !check.ok
    ? M.msg("portal_changed", lang)
    : !flags.autofill
      ? M.flagMessage(flags, lang) ?? M.msg("portal_changed", lang)
      : !flags.decide
        ? M.flagMessage(flags, lang) ?? M.msg("service_off", lang)
        : null;
  if (offMessage) {
    console.log("page check or flag: nothing automatic", check.reason ?? "flag");
    if (!check.ok) send({ type: "event", name: "pagecheck_failed" });
    panel.start.hidden = true;
    panel.status.textContent = offMessage;
    return;
  }

  function waitFor(sel, timeoutMs) {
    return new Promise((resolve) => {
      const done = (value) => { obs.disconnect(); clearTimeout(timer); resolve(value); };
      const obs = new MutationObserver(() => { const found = document.querySelector(sel); if (found) done(found); });
      const timer = setTimeout(() => done(null), timeoutMs);
      const el = document.querySelector(sel);
      if (el) return done(el);
      obs.observe(document.documentElement, { childList: true, subtree: true });
    });
  }

  // DataTables adds the length selector and rows after load, so keep looking until the page passes or time runs out.
  async function waitForPage(timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    let result = P.evaluatePage(P.snapshotPage(document), L.CATEGORIES);
    while (Date.now() < deadline && !(result.ok && !result.empty)) {
      await sleep(250);
      result = P.evaluatePage(P.snapshotPage(document), L.CATEGORIES);
    }
    return result;
  }

  // ---------- Reading the page ----------

  function readRow(tr) {
    const id = tr.id?.match(/^documento_(\d+)$/)?.[1];
    if (!id || tr.cells.length < 6) return null;
    const text = (i) => tr.cells[i].textContent.replace(/\s+/g, " ").trim();
    const [nif, ...name] = text(0).split(" - ");
    const number = text(1);
    return {
      id, nif: nif.trim(), merchant: name.join(" - "), number, docType: number.split(" ")[0],
      date: text(2), vat: L.parseEuro(text(3)), total: L.parseEuro(text(4)), lines: null,
    };
  }

  // The detail page assigns the VAT lines to a JS array; match brackets rather than trusting what follows it.
  function extractArray(html, name) {
    const at = html.indexOf(name);
    if (at < 0) return null;
    const start = html.indexOf("[", at);
    let depth = 0, inStr = false, escaped = false;
    for (let i = start; i < html.length; i++) {
      const ch = html[i];
      if (inStr) {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === '"') inStr = false;
      } else if (ch === '"') inStr = true;
      else if (ch === "[") depth++;
      else if (ch === "]" && --depth === 0) return JSON.parse(html.slice(start, i + 1));
    }
    return null;
  }

  async function fetchLines(inv) {
    try {
      const url = new URL(`detalheDocumentoAdquirente.action?idDocumento=${inv.id}&dataEmissaoDocumento=${inv.date}`, location.href);
      const linhas = extractArray(await (await fetch(url, { credentials: "include" })).text(), "dadosLinhasDocumento");
      return linhas ? L.fromPortalLines(linhas) : null;
    } catch (e) {
      console.log("🔍 detail page failed", inv.id, e.message);
      return null;
    }
  }

  // ---------- Deciding and applying ----------

  // History is only sent on re-asks, so a first decision never depends on which rows happened to finish first.
  async function process(id, useHistory = false) {
    const e = entries.get(id);
    const preset = document.getElementById(`documento_${id}`)?.querySelector(".selecaoSector button.active");
    if (preset) return Object.assign(e, { status: "user", code: preset.value }), paintRow(id), paintPanel();
    const history = useHistory ? settledHistory(e) : [];
    e.status = "deciding";
    paintRow(id);
    e.inv.lines ??= await fetchLines(e.inv);
    e.historyCount = history.length;
    const d = (await send({ type: "decide", payload: L.buildPayload(e.inv, history) })) ?? { ok: false, reason: "network" };
    if (d.flags) flags = d.flags;
    e.decision = d;
    if (!d.ok) { e.status = "error"; e.note = M.errorMessage(d.reason, lang); }
    else if (!Object.hasOwn(L.CATEGORIES, d.code)) { e.status = "error"; e.note = M.errorMessage("bad_response", lang); }
    else if (e.status !== "user") {
      e.code = d.code;
      const auto = d.action === "auto" && flags.autofill;
      const allowed = auto && (await mayAutoFill(id, d));
      if (e.status !== "user") {
        e.paywalled = auto && !allowed;
        e.status = auto && allowed ? "apply" : "ask";
      }
    }
    if (e.status === "apply") click(id, e.code);
    paintRow(id);
    paintPanel();
  }

  // With payments on, an automatic fill takes one of the season's free slots (one per invoice, so a re-run costs nothing).
  // A paid pass, a user's own keys and payments being off all let it through. Past the limit the row keeps its best guess and "Usar".
  async function mayAutoFill(id, d) {
    if (flags.pay !== true || d.byok) return true;
    const res = await send({ type: "license-claim", id, autoAllowed: d.autoAllowed !== false });
    if (!res) return true;
    if (res.paid) license.paid = true;
    if (!res.allowed && !limitReported) {
      limitReported = true;
      send({ type: "event", name: "free_limit" });
    }
    return res.allowed;
  }

  // After payment the rows held back at the limit are filled from the answers already received.
  function releasePaywalled() {
    for (const e of entries.values()) {
      if (!e.paywalled || e.status !== "ask") continue;
      e.paywalled = false;
      e.status = "apply";
      click(e.inv.id, e.code);
      paintRow(e.inv.id);
    }
    reportRun();
  }

  async function refreshLicense(poll = false) {
    const s = await send({ type: poll ? "license-poll" : "license-status" });
    if (!s) return;
    license = s;
    if (license.paid && flags.pay === true) releasePaywalled();
    paintPanel();
  }

  async function startCheckout() {
    panel.unlock.disabled = true;
    send({ type: "event", name: "checkout_click" });
    const res = await send({ type: "checkout", lang });
    panel.unlock.disabled = false;
    payFailed = !res?.ok;
    await refreshLicense();
    paintPanel();
  }

  function answerWouldPay(answer) {
    askDone = true;
    license.asked = true;
    send({ type: "would-pay", answer });
    paintPanel();
  }

  // Fails closed: no click unless the button's label is the one this code should have.
  function click(id, code) {
    const e = entries.get(id);
    if (!Object.hasOwn(L.CATEGORIES, code)) { e.status = "mismatch"; e.note = M.msg("mismatch", lang); return; }
    const tr = document.getElementById(`documento_${id}`);
    if (!tr) return; // on another list page; applied when it renders
    const active = tr.querySelector(".selecaoSector button.active");
    if (active && active.value !== code) { e.status = "user"; e.code = active.value; return; }
    const btn = tr.querySelector(`.selecaoSector button[value="${code}"]`);
    if (!btn || btn.dataset.originalTitle?.trim() !== L.CATEGORIES[code]?.title) {
      e.status = "mismatch";
      e.note = M.msg("mismatch", lang);
      return;
    }
    if (!active) queueClick(btn);
    e.status = "applied";
    if (!e.accepted && !e.autoCode) Object.assign(e, { autoFilled: true, autoCode: code });
  }

  // Picking a sector for one invoice makes the portal ask whether to give the merchant's other invoices on the
  // page the same sector. Jev decides each invoice separately, so our clicks run one at a time and answer
  // "Only this". A modal the user triggers is left for the user.
  let clickChain = Promise.resolve();
  function queueClick(btn) {
    clickChain = clickChain.then(async () => {
      btn.click();
      await answerSameSectorModal();
    });
  }

  function sameSectorModal() {
    const m = document.querySelector("#modalPendencias") ?? document.querySelector("#allBtn")?.closest(".modal");
    return m && (m.classList.contains("in") || getComputedStyle(m).display === "block") ? m : null;
  }

  async function answerSameSectorModal() {
    let m = sameSectorModal();
    if (!m) { await sleep(60); m = sameSectorModal(); }
    if (!m) return;
    const onlyThis = m.querySelector("#oneBtn");
    if (!onlyThis) {
      console.log("🔍 same-sector modal has an unexpected layout; leaving it for the user");
      return;
    }
    onlyThis.click();
    for (let i = 0; i < 40 && sameSectorModal(); i++) await sleep(50);
    if (!sameSectorModal()) document.querySelectorAll(".modal-backdrop").forEach((b) => b.remove());
  }

  async function run(ids, limit = 4, useHistory = false) {
    const queue = [...ids];
    await Promise.all(Array.from({ length: limit }, async () => {
      while (queue.length) await process(queue.shift(), useHistory);
    }));
    // Second pass: an amber row is asked again once more of its merchant's invoices are settled.
    // Confident rows are left alone: the same shop can sell a meal and a loaf of bread.
    const again = [...entries.values()].filter((e) => e.status === "ask" && !e.paywalled && settledHistory(e).length > (e.historyCount ?? 0));
    if (again.length) await run(again.map((e) => e.inv.id), limit, true);
  }

  async function runAndReport(ids) {
    await run(ids);
    reportRun();
  }

  let reported = { shown: 0, filled: 0, answered: 0, review: 0 };
  function reportRun() {
    const all = [...entries.values()];
    const now = {
      shown: all.length,
      filled: all.filter((e) => e.autoFilled).length,
      answered: all.filter((e) => e.decision?.ok && !e.autoFilled).length,
      review: all.filter((e) => e.status === "ask" && e.decision?.ok && !e.paywalled).length,
    };
    const data = Object.fromEntries(Object.keys(now).map((k) => [k, now[k] - reported[k]]));
    reported = now;
    if (Object.values(data).some(Boolean)) send({ type: "event", name: "run_end", data });
  }

  function pendingTotal() {
    return Number(document.querySelector("#listaPendencias_info")?.textContent.match(/\d+/)?.[0] ?? entries.size);
  }

  function settledHistory(e) {
    return [...entries.values()]
      .filter((o) => o !== e && o.inv.nif === e.inv.nif && (o.status === "applied" || o.status === "user"))
      .map((o) => o.code);
  }

  function scanRows() {
    const fresh = [];
    for (const tr of table.tBodies[0]?.rows ?? []) {
      const inv = readRow(tr);
      if (!inv) continue;
      if (!entries.has(inv.id)) { entries.set(inv.id, { inv, status: "new" }); fresh.push(inv.id); }
      else if (entries.get(inv.id).status === "apply") {
        if (flags.autofill) click(inv.id, entries.get(inv.id).code);
        else entries.get(inv.id).status = "ask";
      }
      paintRow(inv.id);
    }
    return fresh;
  }

  // Show every row the list allows (max 50 a page) so one pass covers as much as possible.
  function showAllRows() {
    const sel = document.querySelector('select[name="listaPendencias_length"]');
    const max = sel && [...sel.options].map((o) => o.value).sort((a, b) => b - a)[0];
    if (sel && sel.value !== max) {
      sel.value = max;
      sel.dispatchEvent(new Event("change", { bubbles: true }));
    }
  }

  async function sort() {
    started = true;
    panel.go.disabled = true;
    panel.go.textContent = t("panel_sorting");
    paintPanel();
    send({ type: "event", name: "run_start", data: { pending: pendingTotal(), season: flags.season } });
    showAllRows();
    await runAndReport(scanRows());
    send({ type: "event", name: "run_complete" });
    runDone = true;
    panel.start.hidden = true;
    paintPanel();
  }

  // Only row insertions (DataTables redraws); our own notes and clicks change cells, not the tbody's children.
  new MutationObserver(() => started && runAndReport(scanRows())).observe(table.tBodies[0], { childList: true });

  // A click the user makes themselves always wins over ours.
  table.addEventListener("click", (ev) => {
    const btn = ev.target.closest?.(".selecaoSector button");
    const id = btn?.closest("tr")?.id?.match(/^documento_(\d+)$/)?.[1];
    if (!ev.isTrusted || !id || !entries.has(id) || ev.target.closest(".efr-apply")) return;
    const e = entries.get(id);
    Object.assign(e, { status: "user", code: btn.value });
    if (e.autoFilled) e.corrected = btn.value !== e.autoCode;
    paintRow(id);
    paintPanel();
  }, true);

  // Only listens; Submeter is always pressed by the user. The count of corrected rows is the accuracy measure.
  document.addEventListener("click", (ev) => {
    if (!started || !ev.isTrusted || !ev.target.closest?.("#guardarResolverListaPendenciasBtn")) return;
    const filled = [...entries.values()].filter((e) => e.autoFilled);
    const changed = filled.filter((e) => !e.correctedSent && (e.corrected || rowDiffers(e)));
    changed.forEach((e) => (e.correctedSent = true));
    const correctedTo = {};
    for (const e of changed) {
      const to = document.getElementById(`documento_${e.inv.id}`)?.querySelector(".selecaoSector button.active")?.value;
      if (to && to !== e.autoCode && Object.hasOwn(L.CATEGORIES, to)) correctedTo[to] = (correctedTo[to] ?? 0) + 1;
    }
    send({ type: "event", name: "submit_after_run", data: { autofilled: filled.length, corrected: changed.length, correctedTo } });
  }, true);

  function rowDiffers(e) {
    const tr = document.getElementById(`documento_${e.inv.id}`);
    return Boolean(tr) && tr.querySelector(".selecaoSector button.active")?.value !== e.autoCode;
  }

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg.type !== "nif-updated") return;
    const redo = [...entries.values()].filter((e) => e.inv.nif === msg.nif && e.status === "ask").map((e) => e.inv.id);
    runAndReport(redo);
  });

  // ---------- Drawing ----------

  const h = (tag, attrs = {}, ...children) => {
    const node = Object.assign(document.createElement(tag), attrs);
    node.append(...children);
    return node;
  };

  function paintRow(id) {
    const e = entries.get(id);
    const tr = document.getElementById(`documento_${id}`);
    if (!tr) return;
    tr.classList.remove("efr-auto", "efr-ask", "efr-busy");
    tr.querySelector(".efr-note")?.remove();
    const d = e.decision;
    const name = e.code ? L.CATEGORIES[e.code]?.name : "";
    const pct = d?.ok ? Math.round(d.confidence * 100) : 0;
    const note = h("div", { className: "efr-note" });
    // The pressed button already names the category, so a filled-in row only shows the confidence; the reason opens on click.
    const reasonControls = (code, ...lead) => {
      const reason = h("span", { className: "efr-reason", hidden: true }, t(`reason_${code}`));
      const why = h("button", { type: "button", className: "efr-why", textContent: t("row_why") });
      why.setAttribute("aria-expanded", "false");
      why.addEventListener("click", () => {
        reason.hidden = !reason.hidden;
        why.setAttribute("aria-expanded", String(!reason.hidden));
      });
      note.append(h("span", { className: "efr-line" }, ...lead, why), reason);
    };

    if (e.status === "deciding") { tr.classList.add("efr-busy"); note.append(t("row_deciding")); }
    else if (e.status === "applied") {
      tr.classList.add("efr-auto");
      reasonControls(e.code, `${e.accepted ? `${t("row_your_choice")} · ` : ""}${t("row_jev", { pct })} `);
    } else if (e.status === "user") { tr.classList.add("efr-auto"); note.append(t("row_your_choice")); }
    else if (lookingUp(e)) { tr.classList.add("efr-busy"); note.append(M.msg("merchant_pending", lang)); }
    else if (e.status === "ask") {
      tr.classList.add("efr-ask");
      const [, second] = Object.entries(d.probabilities).filter(([c]) => Object.hasOwn(L.CATEGORIES, c)).sort((a, b) => b[1] - a[1]);
      const alt = second ? t("row_runner_up", { name: L.CATEGORIES[second[0]].name, pct: Math.round(second[1] * 100) }) : "";
      note.append(h("b", {}, t(e.paywalled ? "row_free_limit" : "row_check_receipt")), ` ${t("row_best_guess", { name, pct })}${alt}.${d.caeKnown ? "" : ` ${M.msg("merchant_pending", lang)}`} `);
      const apply = h("button", { type: "button", className: "efr-apply" }, t("row_use", { name }));
      apply.addEventListener("click", () => {
        send({ type: "event", name: "usar_click" });
        e.accepted = true;
        click(id, e.code);
        paintRow(id);
        paintPanel();
      });
      reasonControls(e.code, apply, " ");
    } else if (e.status === "mismatch" || e.status === "error") { tr.classList.add("efr-ask"); note.append(e.note ?? ""); }
    else return;
    tr.cells[0].append(note);
  }

  // The merchant is still queued for a register lookup, so there is no real guess to show yet.
  function lookingUp(e) {
    return e.status === "ask" && !e.decision?.caeKnown && !(e.decision?.confidence > 0);
  }

  function paintPanel() {
    const all = [...entries.values()];
    const is = (...s) => all.filter((e) => s.includes(e.status));
    const done = is("applied", "user");
    const asks = is("ask", "mismatch", "error").filter((e) => !lookingUp(e));
    const ready = L.deduction(done.map((e) => ({ inv: e.inv, code: e.code })));
    const waiting = L.deduction([...done, ...is("ask")].map((e) => ({ inv: e.inv, code: e.code }))) - ready;
    const total = pendingTotal();
    panel.count.textContent = t("panel_pending", { n: total });
    const stat = (n, label) => h("div", {}, h("b", {}, String(n)), h("span", {}, label));
    panel.stats.replaceChildren(stat(done.length, t("stat_filled")), stat(asks.length, t("stat_need_you")), stat(`${all.length}/${total}`, t("stat_seen")));
    panel.money.replaceChildren(h("b", {}, I.money(ready)), h("span", {}, t("money_ready")), ...(waiting > 0 ? [h("small", {}, t("money_waiting", { amount: I.money(waiting) }))] : []));
    panel.results.hidden = !started;
    send({ type: "status" }).then((s) => {
      const bits = [];
      if (s?.byok && !s.hasJevKey) bits.push(M.msg("byok_missing", lang));
      if (s?.byok && !s.hasNifptKey) bits.push(t("nifpt_missing"));
      if (s?.byok && s.queued) bits.push(t("nifpt_queued", { n: s.queued }));
      if (!flags.autofill || flags.message) bits.push(M.flagMessage(flags, lang) ?? M.msg("portal_changed", lang));
      if (total > all.length && started) bits.push(t("more_pages"));
      if (payFailed) bits.push(t("pay_failed"));
      panel.status.textContent = bits.join(" ");
      paintPay(s);
    });
  }

  // The unlock line, the pending state and the one-time "would you pay" question. All hidden unless payments are on.
  function paintPay(s) {
    const on = flags.pay === true && !s?.byok && started;
    panel.pay.hidden = !on;
    if (!on) return;
    const price = I.money(flags.price ?? 3.99);
    const season = t("season_label", { season: license.season ?? flags.season ?? "2027", year: Number(license.season ?? flags.season ?? 2027) - 1 });
    const left = [...entries.values()].filter((e) => e.paywalled && e.status === "ask").length;
    const showCta = !license.paid && left > 0;
    panel.unlock.hidden = !showCta;
    if (showCta) {
      panel.unlock.textContent = t(left === 1 ? "pay_cta_one" : "pay_cta", { n: left, price });
      if (!paywallReported) {
        paywallReported = true;
        send({ type: "event", name: "paywall_shown" });
      }
    }
    panel.paynote.textContent = license.paid ? t("pay_active", { season }) : showCta ? t("pay_note", { season }) : "";
    const waiting = Boolean(license.pending?.sawPending);
    panel.pending.hidden = license.paid || !waiting;
    const showAsk = runDone && entries.size > 0 && !license.paid && !waiting && (!license.asked || askDone);
    panel.ask.hidden = !showAsk;
    if (showAsk) {
      panel.q.textContent = askDone ? t("would_pay_thanks") : t("would_pay_q", { price });
      panel.yes.hidden = panel.no.hidden = askDone;
    }
  }

  function buildPanel() {
    const host = document.createElement("div");
    host.style.cssText = "position:fixed;right:16px;bottom:16px;z-index:2147483647";
    const root = host.attachShadow({ mode: "open" });
    // Icons: Lucide "settings" and "chevron-down".
    const icon = (d) => `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
    root.innerHTML = `<style>
      :host { --green: #1f5f4a; --green-dark: #174a39; --ink: #1d2622; --muted: #55635d; --rule: #dde3e0; --amber: #7a4a00; }
      .p { width: 272px; font-family: inherit; font-size: 13px; line-height: 1.4; color: var(--ink); background: #fff; border: 1px solid #b7c3bd; border-radius: 4px; box-shadow: 0 2px 8px rgba(20, 45, 35, .2); overflow: hidden; }
      ::selection { background: #cfe3da; }
      header { display: flex; align-items: center; gap: 2px; padding: 6px 6px 6px 12px; color: #fff; background: var(--green); }
      header .mark { margin-right: 8px; height: 22px; width: auto; }
      header div { flex: 1; } header strong { font-size: 13px; } header span { display: block; font-size: 11px; line-height: 1.2; color: #c9e0d6; }
      .icon { display: grid; place-items: center; width: 28px; height: 28px; padding: 0; color: #e3efe9; background: none; border: 0; border-radius: 3px; cursor: pointer; }
      .icon:hover { background: rgba(255, 255, 255, .14); }
      .min svg { transition: transform .2s cubic-bezier(.2, .8, .2, 1); }
      .p.small .min svg { transform: rotate(180deg); }
      button:focus-visible { outline: 2px solid #9fd3bd; outline-offset: -2px; }
      .body { padding: 12px; } .p.small .body { display: none; }
      .start { display: flex; align-items: center; justify-content: space-between; gap: 8px; color: var(--muted); }
      .go { white-space: nowrap; padding: 6px 12px; font: inherit; font-weight: 600; color: #fff; background: var(--green); border: 1px solid var(--green-dark); border-radius: 4px; cursor: pointer; }
      .go:hover { background: var(--green-dark); } .go:disabled { opacity: .7; cursor: progress; }
      .stats { display: grid; grid-template-columns: repeat(3, 1fr); margin-top: 12px; padding: 8px 0; border-block: 1px solid var(--rule); }
      .start[hidden] + .results .stats { margin-top: 0; padding-top: 0; border-top: 0; }
      .stats div + div { padding-left: 10px; border-left: 1px solid var(--rule); }
      .stats b { display: block; font-size: 18px; font-variant-numeric: tabular-nums; } .stats span { font-size: 11px; color: var(--muted); }
      .money { margin-top: 10px; } .money b { margin-right: 6px; font-size: 22px; color: var(--green); font-variant-numeric: tabular-nums; }
      .money small { display: block; font-size: 12px; color: var(--amber); }
      .pay { display: grid; gap: 6px; margin-top: 10px; } .pay p { margin: 0; font-size: 12px; color: var(--muted); } .pay p:empty { display: none; }
      .unlock { width: 100%; padding: 7px 10px; font: inherit; font-weight: 600; color: #fff; background: var(--green); border: 1px solid var(--green-dark); border-radius: 4px; cursor: pointer; }
      .unlock:hover { background: var(--green-dark); } .unlock:disabled { opacity: .7; cursor: progress; }
      .pay .pending { color: var(--amber); }
      .check { padding: 0; font: inherit; color: inherit; background: none; border: 0; text-decoration: underline; cursor: pointer; }
      .ask { display: flex; align-items: center; gap: 6px; font-size: 12px; } .ask .q { flex: 1; }
      .mini { padding: 2px 10px; font: inherit; font-weight: 600; color: var(--green); background: #fff; border: 1px solid var(--green); border-radius: 4px; cursor: pointer; }
      .mini:hover { background: #e3efe9; }
      .status { margin: 8px 0 0; font-size: 12px; color: var(--amber); } .status:empty { display: none; }
      .legal { margin: 10px 0 0; font-size: 10.5px; line-height: 1.3; color: var(--muted); }
      [hidden] { display: none !important; }
    </style>
    <section class="p" lang="${lang === "pt" ? "pt-PT" : "en"}" aria-label="e-Fatura Rescue">
      <header>
        <img class="mark" src="${chrome.runtime.getURL("icons/mark-white.png")}" alt="" width="21" height="22">
        <div><strong>e-Fatura Rescue</strong><span>${t("panel_byline")}</span></div>
        <button class="icon settings" title="${t("panel_settings")}" aria-label="${t("panel_settings")}">${icon('<path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"/><circle cx="12" cy="12" r="3"/>')}</button>
        <button class="icon min" title="${t("panel_collapse")}" aria-label="${t("panel_collapse")}" aria-expanded="true">${icon('<path d="m6 9 6 6 6-6"/>')}</button>
      </header>
      <div class="body">
        <div class="start"><span class="count"></span><button class="go">${t("panel_sort")}</button></div>
        <div class="results" hidden>
          <div class="stats"></div><div class="money"></div>
          <div class="pay" hidden>
            <button class="unlock" hidden></button>
            <p class="paynote"></p>
            <p class="pending" hidden><span>${t("pay_pending")}</span> <button class="check">${t("pay_check")}</button></p>
            <div class="ask" hidden><span class="q"></span><button class="mini yes">${t("would_pay_yes")}</button><button class="mini no">${t("would_pay_no")}</button></div>
          </div>
        </div>
        <p class="status"></p>
        <p class="legal">${t("not_affiliated")}</p>
      </div>
    </section>`;
    document.body.append(host);
    const $ = (s) => root.querySelector(s);
    $(".go").addEventListener("click", sort);
    $(".unlock").addEventListener("click", startCheckout);
    $(".check").addEventListener("click", () => refreshLicense(true));
    $(".yes").addEventListener("click", () => answerWouldPay(true));
    $(".no").addEventListener("click", () => answerWouldPay(false));
    $(".settings").addEventListener("click", () => chrome.runtime.sendMessage({ type: "open-options" }));
    $(".min").addEventListener("click", () => {
      const small = $(".p").classList.toggle("small");
      $(".min").setAttribute("aria-expanded", String(!small));
      $(".min").title = small ? t("panel_expand") : t("panel_collapse");
    });
    return {
      go: $(".go"), start: $(".start"), count: $(".count"), results: $(".results"), stats: $(".stats"), money: $(".money"), status: $(".status"),
      pay: $(".pay"), unlock: $(".unlock"), paynote: $(".paynote"), pending: $(".pending"), ask: $(".ask"), q: $(".q"), yes: $(".yes"), no: $(".no"),
    };
  }

  function injectStyles() {
    const s = document.createElement("style");
    s.textContent = `
      #listaPendencias tr.efr-auto > td { background: #e3efe9 !important; }
      #listaPendencias tr.efr-ask > td { background: #fbf0dc !important; }
      #listaPendencias tr.efr-busy > td { opacity: .6; }
      .efr-note { margin-top: 4px; font-size: 12px; line-height: 1.4; max-width: 44ch; font-variant-numeric: tabular-nums; }
      tr.efr-auto .efr-note { color: #245c47; }
      tr.efr-ask .efr-note { color: #6b4200; }
      .efr-line { display: flex; flex-wrap: wrap; align-items: baseline; gap: 8px; margin-top: 2px; }
      .efr-reason { display: block; margin-top: 2px; } .efr-reason[hidden] { display: none; }
      .efr-why { padding: 0; font: inherit; color: inherit; background: none; border: 0; text-decoration: underline dotted; text-underline-offset: 2px; cursor: pointer; }
      .efr-apply { padding: 1px 8px; font: inherit; font-weight: 600; color: #6b4200; background: #fff; border: 1px solid #c79a55; border-radius: 4px; cursor: pointer; }
      .efr-apply:hover { background: #fff7ea; }
      .efr-why:focus-visible, .efr-apply:focus-visible { outline: 2px solid currentColor; outline-offset: 2px; }`;
    document.head.append(s);
  }

  // The pass arrives through storage (the background worker polls for it), so no message is needed to hear about it.
  chrome.storage.onChanged.addListener((changes) => {
    if (["paidToken", "pendingUnlock", "unlockError"].some((k) => k in changes)) refreshLicense();
  });
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && license.pending) refreshLicense(true);
  });

  paintPanel();
  refreshLicense();
})();
