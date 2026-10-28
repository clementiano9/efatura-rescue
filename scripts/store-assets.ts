// Builds every Chrome Web Store image for both listing languages into store/assets/{pt,en}/.
// Screenshots 1-5 are real captures of the unpacked extension running in Chrome for Testing on the mock portal
// (demo/server.ts). The extension's proxy origin is answered locally from the cached Jev results, so no key or
// deployed proxy is needed. Run: bun scripts/store-assets.ts
import { chromium, type BrowserContext, type Page } from "playwright-core";
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { deflateSync, inflateSync } from "node:zlib";

const ROOT = resolve(import.meta.dir, "..");
const OUT = join(ROOT, "store", "assets");
const PORT = 3210;
const FIXTURE = `http://localhost:${PORT}/fixture/resolverListaPendenciasAdquirenteForm.action`;
const PROXY_ORIGIN = "https://efatura-rescue-proxy.fly.dev";
const DEFAULT_FLAGS = { decide: true, autofill: true, message: null };
const BAR = 64;
const LANGS = ["pt", "en"] as const;
type Lang = (typeof LANGS)[number];

const COPY: Record<Lang, { locale: string; listing: string; tag: string; marquee: [string, string]; footnote: string; stampLine: string }> = {
  pt: {
    locale: "pt-PT",
    listing: "listing.pt.md",
    tag: "Preenche as faturas óbvias. As dúvidas ficam consigo.",
    marquee: ["Preenche as faturas óbvias.", "As dúvidas ficam consigo."],
    footnote: "Projeto independente. Não afiliado com a Autoridade Tributária e Aduaneira.",
    stampLine: "O Submeter fica consigo",
  },
  en: {
    locale: "en-GB",
    listing: "listing.en.md",
    tag: "Fills in the obvious invoices. The doubts stay with you.",
    marquee: ["Fills in the obvious invoices.", "The doubts stay with you."],
    footnote: "Independent project. Not affiliated with the Autoridade Tributária e Aduaneira.",
    stampLine: "You press Submeter",
  },
};

// ---------- PNG helpers: Playwright writes RGBA, the store wants 24-bit RGB ----------

const CRC = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc32 = (b: Buffer) => {
  let c = 0xffffffff;
  for (const x of b) c = CRC[(c ^ x) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
const chunk = (type: string, data: Buffer) => {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, "ascii");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, crc]);
};

function pngInfo(buf: Buffer) {
  if (buf.readUInt32BE(0) !== 0x89504e47) throw new Error("not a PNG");
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20), bitDepth: buf[24], colorType: buf[25], interlace: buf[28] };
}

function toRgbPng(buf: Buffer): Buffer {
  const { width, height, bitDepth, colorType, interlace } = pngInfo(buf);
  if (bitDepth !== 8 || interlace !== 0 || (colorType !== 2 && colorType !== 6)) throw new Error(`unsupported PNG (depth ${bitDepth}, type ${colorType})`);
  const idat: Buffer[] = [];
  for (let p = 8; p < buf.length; ) {
    const len = buf.readUInt32BE(p);
    if (buf.toString("ascii", p + 4, p + 8) === "IDAT") idat.push(buf.subarray(p + 8, p + 8 + len));
    p += 12 + len;
  }
  const bpp = colorType === 6 ? 4 : 3;
  const stride = width * bpp;
  const raw = inflateSync(Buffer.concat(idat));
  const px = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? px[y * stride + i - bpp] : 0;
      const b = y ? px[(y - 1) * stride + i] : 0;
      const c = y && i >= bpp ? px[(y - 1) * stride + i - bpp] : 0;
      let v = src[i];
      if (ft === 1) v += a;
      else if (ft === 2) v += b;
      else if (ft === 3) v += (a + b) >> 1;
      else if (ft === 4) {
        const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c);
        v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      px[y * stride + i] = v & 0xff;
    }
  }
  const rgb = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) {
    const row = y * (width * 3 + 1);
    rgb[row] = 0;
    for (let x = 0; x < width; x++) {
      const s = y * stride + x * bpp;
      const alpha = bpp === 4 ? px[s + 3] / 255 : 1;
      for (let k = 0; k < 3; k++) rgb[row + 1 + x * 3 + k] = Math.round(px[s + k] * alpha + 255 * (1 - alpha));
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([buf.subarray(0, 8), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(rgb, { level: 9 })), chunk("IEND", Buffer.alloc(0))]);
}

// ---------- Environment: demo server, Jev answers, Chrome ----------

async function loadDemoEnv() {
  const file = join(ROOT, "demo", ".env");
  if (!existsSync(file)) return;
  for (const line of (await readFile(file, "utf8")).split("\n")) {
    const m = line.match(/^\s*(TYPESAFE_[A-Z_]+)\s*=\s*(.*?)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
}

const serverUp = () => fetch(FIXTURE).then((r) => r.ok, () => false);

async function startDemoServer() {
  if (await serverUp()) return null;
  const proc = Bun.spawn([process.execPath, "server.ts"], { cwd: join(ROOT, "demo"), env: { ...process.env, PORT: String(PORT) }, stdout: "ignore", stderr: "ignore" });
  for (let i = 0; i < 60; i++) {
    if (await serverUp()) return proc;
    await Bun.sleep(250);
  }
  proc.kill();
  throw new Error(`demo server did not start on port ${PORT}`);
}

async function findChrome() {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  const base = join(homedir(), ".cache", "chrome-for-testing", "chrome");
  if (existsSync(base)) {
    for (const v of (await readdir(base)).sort().reverse()) {
      for (const arch of ["chrome-mac-arm64", "chrome-mac-x64"]) {
        const p = join(base, v, arch, "Google Chrome for Testing.app", "Contents", "MacOS", "Google Chrome for Testing");
        if (existsSync(p)) return p;
      }
    }
  }
  throw new Error("Chrome for Testing not found. Set CHROME_PATH (branded Chrome 137+ ignores --load-extension).");
}

// The extension is copied with the dev manifest so the localhost mock page matches; the repo is never touched.
async function prepareExtension(dir: string) {
  await cp(join(ROOT, "extension"), dir, { recursive: true });
  await cp(join(dir, "manifest.dev.json"), join(dir, "manifest.json"));
}

async function makeProxy() {
  const { decide, loadInvoices } = await import(join(ROOT, "demo", "jev.ts"));
  const { buildPayload } = await import(join(ROOT, "extension", "lib", "logic.js"));
  const seeds = await Bun.file(join(ROOT, "extension", "lib", "fixture-nifs.json")).json();
  const invoices = (await loadInvoices()).filter((i: any) => i.status === "P");
  const key = (p: any) => JSON.stringify([p.nif, p.exempt, Object.entries(p.vatShares ?? {}).sort()]);
  const byKey = new Map(invoices.map((i: any) => [key(buildPayload(i)), i]));
  const json = (status: number, body: unknown) => ({ status, contentType: "application/json", headers: { "access-control-allow-origin": "*" }, body: JSON.stringify(body) });
  const seen: string[] = [];

  async function answer(method: string, path: string, body: any) {
    seen.push(`${method} ${path}`);
    if (method === "OPTIONS") return { status: 204, headers: { "access-control-allow-origin": "*", "access-control-allow-headers": "*" } };
    if (path === "/v1/flags") return json(200, DEFAULT_FLAGS);
    if (path === "/v1/events") return json(200, { flags: DEFAULT_FLAGS });
    if (path === "/v1/decide" && method === "POST") {
      const inv: any = byKey.get(key(body ?? {}));
      if (!inv) return json(502, { error: "upstream", flags: DEFAULT_FLAGS });
      const history = Object.entries(body.history ?? {}).flatMap(([c, n]) => Array(Number(n)).fill(c));
      const d: any = await decide(inv, "hint", history);
      if (d.error) return json(502, { error: "upstream", flags: DEFAULT_FLAGS });
      return json(200, { code: d.code, confidence: d.confidence, probabilities: d.probabilities, action: d.action, caes: seeds[inv.nif]?.caes ?? [], caeKnown: true, cached: true, flags: DEFAULT_FLAGS });
    }
    return json(200, {}); // any other /v1/* path, including ones added later
  }
  return { answer, seen };
}

// ---------- Shared page pieces ----------

const b64 = async (...p: string[]) => (await readFile(join(ROOT, ...p))).toString("base64");

async function fontCss() {
  const face = async (family: string, file: string, weight: string) =>
    `@font-face{font-family:"${family}";font-weight:${weight};src:url(data:font/woff2;base64,${await b64("site", "fonts", file)}) format("woff2")}`;
  return [await face("Gloock", "gloock.woff2", "400"), await face("Atkinson Hyperlegible", "atkinson-400.woff2", "400"), await face("Atkinson Hyperlegible", "atkinson-700.woff2", "700")].join("\n");
}

async function captions(lang: Lang) {
  const text = await readFile(join(ROOT, "store", COPY[lang].listing), "utf8");
  const list = [...text.matchAll(/^\s*(?:Legenda|Caption): `([^`]+)`/gm)].map((m) => m[1]);
  if (list.length !== 5) throw new Error(`expected 5 captions in ${COPY[lang].listing}, found ${list.length}`);
  return list;
}

const BRAND = { pink: "#F6ECEE", pink2: "#EEDDE2", blue: "#26317A", blue2: "#4E5690", green: "#2C7A4B", rule: "rgba(38,49,122,.22)" };

async function addCaptionBar(page: Page, text: string, css: string, markB64: string) {
  await page.addStyleTag({ content: css });
  await page.evaluate(
    ({ text, markB64, bar, brand }) => {
      const el = document.createElement("div");
      el.id = "store-caption";
      el.style.cssText = `position:fixed;left:0;right:0;bottom:0;height:${bar}px;z-index:2147483647;box-sizing:border-box;display:flex;align-items:center;gap:16px;padding:0 40px;background:${brand.pink};border-top:2px dashed ${brand.rule};color:${brand.blue};font:700 23px/1.2 'Atkinson Hyperlegible',sans-serif`;
      const img = document.createElement("img");
      img.src = `data:image/png;base64,${markB64}`;
      img.style.cssText = "width:34px;height:34px;flex:none";
      const span = document.createElement("span");
      span.textContent = text;
      el.append(img, span);
      document.documentElement.append(el);
      const host = [...document.body.children].find((e) => (e as HTMLElement).shadowRoot) as HTMLElement | undefined;
      if (host) host.style.bottom = `${16 + bar}px`;
    },
    { text, markB64, bar: BAR, brand: BRAND },
  );
  await page.evaluate(async () => {
    await document.fonts.load("700 23px 'Atkinson Hyperlegible'");
    await document.fonts.ready;
  });
}

async function removeCaptionBar(page: Page) {
  await page.evaluate(() => {
    document.getElementById("store-caption")?.remove();
    const host = [...document.body.children].find((e) => (e as HTMLElement).shadowRoot) as HTMLElement | undefined;
    if (host) host.style.bottom = "16px";
  });
}

async function frame(page: Page, text: string, css: string, markB64: string) {
  const raw = await page.screenshot({ type: "png" });
  await addCaptionBar(page, text, css, markB64);
  const captioned = await page.screenshot({ type: "png" });
  await removeCaptionBar(page);
  return { raw, captioned };
}

const scrollRowTo = (page: Page, selector: string, top: number) =>
  page.evaluate(
    ({ selector, top }) => {
      const el = document.querySelector(selector);
      if (!el) throw new Error(`row not found: ${selector}`);
      window.scrollTo(0, el.getBoundingClientRect().top + window.scrollY - top);
    },
    { selector, top },
  );

// ---------- Real captures ----------

async function captureShots(ctx: BrowserContext, lang: Lang, extId: string, caps: string[], css: string, markB64: string) {
  const shots: Buffer[] = [];
  const raws: Buffer[] = [];
  const push = (r: { raw: Buffer; captioned: Buffer }) => (raws.push(r.raw), shots.push(r.captioned));

  const page = await ctx.newPage();
  page.setDefaultTimeout(30_000);
  await page.bringToFront();
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(FIXTURE, { waitUntil: "load" });
  await page.addStyleTag({ content: ".mockbar,#listaPendencias_paginate{display:none!important} body{padding-bottom:300px!important}" });
  await page.locator("button.go").click({ timeout: 20_000 });
  await page.waitForFunction(() => {
    const rows = [...document.querySelectorAll("#listaPendencias tbody tr[id^=documento_]")];
    const auto = rows.filter((r) => r.classList.contains("efr-auto")).length;
    const ask = rows.filter((r) => r.classList.contains("efr-ask")).length;
    const active = document.querySelectorAll("#listaPendencias .selecaoSector button.active").length;
    const modal = document.querySelector(".modal.in, .modal-backdrop");
    return rows.length > 0 && auto + ask === rows.length && active === auto && !modal;
  }, null, { timeout: 60_000 });
  await page.waitForTimeout(600);

  const counts = await page.evaluate(() => ({
    green: document.querySelectorAll("tr.efr-auto").length,
    amber: document.querySelectorAll("tr.efr-ask").length,
    text: document.body.innerText,
  }));
  if (!counts.amber || !counts.green) throw new Error(`unexpected run result: ${counts.green} green, ${counts.amber} amber`);
  if (/mock|localhost|\(dev\)/i.test(counts.text)) throw new Error("page text still shows a mock or dev label");
  console.log(`  [${lang}] run: ${counts.green} green, ${counts.amber} amber`);

  const amber = "tr.efr-ask";
  const mouseAway = () => page.mouse.move(640, 5);

  // 1: panel after a run, green rows and the amber ones together
  await scrollRowTo(page, "#documento_9000009", 30);
  await mouseAway();
  push(await frame(page, caps[0], css, markB64));
  const crops = await page.evaluate(() => {
    const rect = (e: Element) => e.getBoundingClientRect();
    const asks = [...document.querySelectorAll("tr.efr-ask")];
    const first = asks[0].previousElementSibling ?? asks[0];
    const last = asks[asks.length - 1];
    const table = rect(document.querySelector("#listaPendencias")!);
    const host = [...document.body.children].find((e) => (e as HTMLElement).shadowRoot) as HTMLElement;
    const p = rect(host.shadowRoot!.querySelector(".p")!);
    return {
      rows: { x: Math.round(table.left), y: Math.round(rect(first).top), w: 595, h: Math.round(rect(last).bottom - rect(first).top) },
      panel: { x: Math.round(p.left), y: Math.round(p.top), w: Math.round(p.width), h: Math.round(p.height) },
    };
  });

  // 2: an amber row opened: best guess, runner-up, the Usar button and the reason
  const amberWhy = page.locator(`${amber} .efr-why`).first();
  await amberWhy.click();
  await scrollRowTo(page, amber, 190);
  await page.locator(`${amber} .efr-apply`).first().hover();
  push(await frame(page, caps[1], css, markB64));
  await amberWhy.click();

  // 3: the reason under a green row
  const why = page.locator("#documento_9000008 .efr-why");
  await scrollRowTo(page, "#documento_9000008", 90);
  await why.click();
  await mouseAway();
  push(await frame(page, caps[2], css, markB64));
  await why.click();

  // 4: summary with the euro estimate and the untouched Submeter button
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  await mouseAway();
  push(await frame(page, caps[3], css, markB64));
  if (await page.locator("#mockResult").innerText()) throw new Error("Submeter was pressed");
  await page.close();

  // 5: the real options page
  const opt = await ctx.newPage();
  opt.setDefaultTimeout(30_000);
  await opt.bringToFront();
  await opt.setViewportSize({ width: 1280, height: 800 });
  await opt.goto(`chrome-extension://${extId}/options.html`);
  await opt.waitForFunction(() => document.querySelector("[data-i18n=not_affiliated]")?.textContent);
  await opt.addStyleTag({ content: `html{background:${BRAND.pink2}} body{zoom:1.55;margin-top:20px!important;padding:24px 40px 20px!important;background:#fff;box-shadow:0 1px 0 ${BRAND.rule}}` });
  push(await frame(opt, caps[4], css, markB64));
  await opt.close();

  return { shots, raws, crops };
}

// ---------- Tiles ----------

const mark = (b: string) => `<img class="mark" src="data:image/png;base64,${b}" alt="">`;

function tileCss(fonts: string) {
  return `${fonts}
*{box-sizing:border-box;margin:0;padding:0}
body{background:${BRAND.pink};color:${BRAND.blue};font-family:"Atkinson Hyperlegible",sans-serif;-webkit-font-smoothing:antialiased;overflow:hidden;position:relative}
.perf{position:absolute;left:0;right:0;border-top:3px dashed ${BRAND.rule}}
.name{font-family:"Gloock",serif;font-weight:400;letter-spacing:-.01em}`;
}

function smallTile(lang: Lang, fonts: string, markB64: string) {
  return `<!doctype html><meta charset="utf-8"><style>${tileCss(fonts)}
html,body{width:440px;height:280px}
.perf{top:14px} .perf.b{top:auto;bottom:14px}
.wrap{position:absolute;left:32px;right:28px;top:44px}
.mark{width:84px;height:84px;display:block}
.name{font-size:46px;line-height:1;margin-top:16px;white-space:nowrap}
.tag{font-weight:700;font-size:22px;line-height:1.25;color:${BRAND.blue2};margin-top:14px;max-width:370px}
.tag span{display:block}
</style><body><div class="perf"></div><div class="perf b"></div>
<div class="wrap">${mark(markB64)}<div class="name">e-Fatura Rescue</div><p class="tag">${COPY[lang].tag.split(/(?<=\.)\s+/).map((t) => `<span>${t}</span>`).join("")}</p></div></body>`;
}

type Box = { x: number; y: number; w: number; h: number };

// Two crops of the real capture: the invoice rows on a white sheet, with the panel laid over its lower right corner.
function marquee(lang: Lang, fonts: string, markB64: string, shotB64: string, rows: Box, panel: Box) {
  const [a, b] = COPY[lang].marquee;
  const sheet = { left: 740, top: 70, w: rows.w + 28, h: rows.h + 28 };
  const crop = (c: Box) => `width:${c.w}px;height:${c.h}px;background:url(data:image/png;base64,${shotB64}) no-repeat -${c.x}px -${c.y}px/1280px 800px`;
  return `<!doctype html><meta charset="utf-8"><style>${tileCss(fonts)}
html,body{width:1400px;height:560px}
.perf{top:18px}.perf.b{top:auto;bottom:18px}
.copy{position:absolute;left:64px;top:60px;bottom:48px;width:630px;display:flex;flex-direction:column;align-items:flex-start}
.brand{display:flex;align-items:center;gap:16px;font-weight:700;font-size:26px;color:${BRAND.blue2}}
.mark{width:64px;height:64px}
h1{font:400 54px/1.04 "Gloock",serif;letter-spacing:-.015em;margin-top:34px;text-wrap:balance}
h1 span{display:block}h1 span+span{color:${BRAND.green};margin-top:6px}
.stamp{margin-top:30px;padding:9px 16px 7px;border:3.5px solid ${BRAND.green};outline:1.5px solid ${BRAND.green};outline-offset:3px;color:${BRAND.green};font:700 20px/1 "Atkinson Hyperlegible",sans-serif;letter-spacing:.08em;text-transform:uppercase;transform:rotate(-2deg);transform-origin:left center}
.foot{margin-top:auto;font-size:16px;color:${BRAND.blue2}}
.sheet{position:absolute;left:${sheet.left}px;top:${sheet.top}px;width:${sheet.w}px;height:${sheet.h}px;background:#fff;padding:14px;transform:rotate(1deg);box-shadow:0 2px 0 rgba(38,49,122,.2),0 36px 60px -30px rgba(38,49,122,.65)}
.sheet .perf{top:0}
.rows{${crop(rows)}}
.panel{position:absolute;left:${sheet.left + sheet.w - panel.w - 12}px;top:${sheet.top + sheet.h - 110}px;border-radius:4px;box-shadow:0 2px 0 rgba(38,49,122,.2),0 22px 40px -14px rgba(38,49,122,.6);${crop(panel)}}
</style><body><div class="perf"></div><div class="perf b"></div>
<div class="copy"><div class="brand">${mark(markB64)}e-Fatura Rescue</div>
<h1><span>${a}</span><span>${b}</span></h1><div class="stamp">${COPY[lang].stampLine}</div><p class="foot">${COPY[lang].footnote}</p></div>
<div class="sheet"><div class="perf"></div><div class="rows"></div></div><div class="panel"></div></body>`;
}

async function renderHtml(ctx: BrowserContext, html: string, width: number, height: number) {
  const page = await ctx.newPage();
  await page.bringToFront();
  await page.setViewportSize({ width, height });
  await page.setContent(html, { waitUntil: "load" });
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(150);
  const png = await page.screenshot({ type: "png", clip: { x: 0, y: 0, width, height } });
  await page.close();
  return png;
}

// ---------- Main ----------

const EXPECT: Record<string, [number, number]> = { screenshot: [1280, 800], "tile-small": [440, 280], "tile-marquee": [1400, 560], icon: [128, 128] };

async function save(lang: Lang, name: string, buf: Buffer, rgb = true) {
  const dir = join(OUT, lang);
  await mkdir(dir, { recursive: true });
  const out = rgb ? toRgbPng(buf) : buf;
  const info = pngInfo(out);
  const kind = Object.keys(EXPECT).find((k) => name.startsWith(k))!;
  const [w, h] = EXPECT[kind];
  if (info.width !== w || info.height !== h) throw new Error(`${lang}/${name} is ${info.width}x${info.height}, expected ${w}x${h}`);
  if (rgb && info.colorType !== 2) throw new Error(`${lang}/${name} is not 24-bit RGB`);
  await writeFile(join(dir, name), out);
  console.log(`  ${lang}/${name}  ${info.width}x${info.height}  ${rgb ? "RGB" : "RGBA"}  ${(out.length / 1024).toFixed(0)} KB`);
}

function withTimeout<T>(p: Promise<T>, ms: number) {
  let timer: ReturnType<typeof setTimeout>;
  const limit = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(`no progress for ${ms / 1000} s`)), ms)));
  return Promise.race([p, limit]).finally(() => clearTimeout(timer));
}

async function main() {
  await loadDemoEnv();
  process.env.PW_EXPERIMENTAL_SERVICEWORKER_NETWORK_EVENTS = "1";
  const chrome = await findChrome();
  const temp = await mkdtemp(join(tmpdir(), "efr-store-assets-"));
  let server: ReturnType<typeof Bun.spawn> | null = null;
  const cleanup = async () => {
    if (server) {
      server.kill();
      await server.exited;
      server = null;
    }
    await rm(temp, { recursive: true, force: true });
  };
  for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => cleanup().finally(() => process.exit(1)));
  const watchdog = setTimeout(() => cleanup().finally(() => { console.error("timed out after 10 minutes"); process.exit(1); }), 600_000);
  try {
    server = await startDemoServer();
    const proxy = await makeProxy();
    const fonts = await fontCss();
    const css = `${fonts}`;
    const markB64 = await b64("extension", "icons", "icon-128.png");
    const ext = join(temp, "extension");
    await prepareExtension(ext);

    // One browser serves both languages: relaunching Chrome right after closing it left the second one unresponsive.
    const launch = async () => {
      const ctx = await chromium.launchPersistentContext(join(temp, `profile-${Date.now()}`), {
        executablePath: chrome,
        headless: true,
        viewport: { width: 1280, height: 800 },
        deviceScaleFactor: 1,
        args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`, "--hide-scrollbars", "--no-first-run", "--no-default-browser-check"],
        ignoreDefaultArgs: ["--disable-extensions"],
      });
      await ctx.route((u) => u.origin === PROXY_ORIGIN, async (route) => {
        const req = route.request();
        let body: any = null;
        try { body = req.postDataJSON(); } catch {}
        await route.fulfill(await proxy.answer(req.method(), new URL(req.url()).pathname, body));
      });
      const sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent("serviceworker", { timeout: 15_000 }));
      return { ctx, extId: new URL(sw.url()).host };
    };

    const buildLang = async ({ ctx, extId }: Awaited<ReturnType<typeof launch>>, lang: Lang) => {
      const setup = await ctx.newPage();
      await setup.goto(`chrome-extension://${extId}/options.html`);
      await setup.evaluate((l) => chrome.storage.local.set({ lang: l, sendEvents: true }), lang);
      await setup.close();

      const caps = await captions(lang);
      const { shots, raws, crops } = await captureShots(ctx, lang, extId, caps, css, markB64);
      const names = ["screenshot-1-panel.png", "screenshot-2-amber-row.png", "screenshot-3-reason.png", "screenshot-4-summary.png", "screenshot-5-settings.png"];
      for (const [i, n] of names.entries()) await save(lang, n, shots[i]);

      await save(lang, "tile-small-440x280.png", await renderHtml(ctx, smallTile(lang, fonts, markB64), 440, 280));
      await save(lang, "tile-marquee-1400x560.png", await renderHtml(ctx, marquee(lang, fonts, markB64, raws[0].toString("base64"), crops.rows, crops.panel), 1400, 560));
      await save(lang, "icon-128.png", Buffer.from(await Bun.file(join(ROOT, "extension", "icons", "icon-128.png")).bytes()), false);
    };

    // Headless Chrome occasionally stops responding without Playwright noticing, so each language has a time limit and a retry on a fresh browser.
    let session: Awaited<ReturnType<typeof launch>> | null = null;
    const dispose = async () => {
      const old = session;
      session = null;
      if (old) await withTimeout(old.ctx.close(), 5000).catch(() => {});
    };
    try {
      for (const lang of LANGS.filter((l) => !process.argv[2] || process.argv[2] === l)) {
        console.log(`${lang}:`);
        for (let attempt = 1; ; attempt++) {
          try {
            session ??= await withTimeout(launch(), 30_000);
            await withTimeout(buildLang(session, lang), 90_000);
            break;
          } catch (e) {
            await dispose();
            if (attempt >= 3) throw e;
            console.log(`  attempt ${attempt} failed (${(e as Error).message.split("\n")[0]}), retrying`);
          }
        }
      }
    } finally {
      await dispose();
    }
    if (proxy.seen.length) console.log(`proxy calls answered locally: ${[...new Set(proxy.seen)].join(", ")}`);
  } finally {
    clearTimeout(watchdog);
    await cleanup();
  }
}

await main().then(
  () => process.exit(0),
  (e) => {
    console.error(e);
    process.exit(1);
  },
);
