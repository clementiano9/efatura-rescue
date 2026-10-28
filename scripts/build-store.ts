import { cp, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";

export const PROXY_ORIGIN = "https://efatura-rescue-proxy.fly.dev/*";

const DEV_FILES = ["config.local.json", "sync-keys.ts", "README.md", "lib/fixture-nifs.json"];
const DEV_PATTERNS = [/^manifest\..+\.json$/, /(^|\/)\.DS_Store$/, /\.map$/];

export const ALLOWLIST: (string | RegExp)[] = [
  "manifest.json",
  "background.js",
  "content.js",
  "options.html",
  "options.js",
  "lib/logic.js",
  "lib/proxy.js",
  "lib/pow.js",
  "lib/events.js",
  "lib/messages.js",
  "lib/pagecheck.js",
  "lib/byok.js",
  "lib/i18n.js",
  /^_locales\/(pt_PT|en)\/messages\.json$/,
  /^icons\/[\w-]+\.png$/,
];

const FORBIDDEN_STRINGS = ["localhost", "127.0.0.1"];
const KEY_PATTERN = /sk-or-v1-[0-9a-f]{16,}/;
const BYOK_ORIGINS = ["https://openrouter.ai/*", "https://api.typesafe.ai/*", "https://www.nif.pt/*"];

export class BuildError extends Error {
  constructor(public problems: string[]) {
    super(`Store build failed:\n- ${problems.join("\n- ")}`);
  }
}

async function listFiles(dir: string, base = dir): Promise<string[]> {
  const out: string[] = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...(await listFiles(p, base)));
    else out.push(relative(base, p).split("\\").join("/"));
  }
  return out.sort();
}

const isLocal = (s: unknown) => typeof s === "string" && FORBIDDEN_STRINGS.some((f) => s.includes(f));

function stripLocalhost(manifest: any) {
  const clean = (arr: unknown) => (Array.isArray(arr) ? arr.filter((s) => !isLocal(s)) : arr);
  if (manifest.host_permissions) manifest.host_permissions = clean(manifest.host_permissions);
  if (manifest.optional_host_permissions) manifest.optional_host_permissions = clean(manifest.optional_host_permissions);
  if (manifest.content_scripts) {
    manifest.content_scripts = manifest.content_scripts
      .map((c: any) => ({ ...c, matches: clean(c.matches) }))
      .filter((c: any) => c.matches?.length);
  }
  if (manifest.web_accessible_resources) {
    manifest.web_accessible_resources = manifest.web_accessible_resources
      .map((w: any) => ({ ...w, ...(w.matches ? { matches: clean(w.matches) } : {}) }))
      .filter((w: any) => w.matches === undefined || w.matches.length);
  }
  if (manifest.externally_connectable?.matches) {
    manifest.externally_connectable.matches = clean(manifest.externally_connectable.matches);
    if (!manifest.externally_connectable.matches.length) delete manifest.externally_connectable;
  }
}

function manifestReferences(m: any): string[] {
  const refs = new Set<string>();
  const add = (p?: string) => p && refs.add(p.replace(/^\//, ""));
  add(m.background?.service_worker);
  add(m.options_page);
  add(m.action?.default_popup);
  Object.values(m.icons ?? {}).forEach((p) => add(p as string));
  Object.values(m.action?.default_icon ?? {}).forEach((p) => add(p as string));
  for (const c of m.content_scripts ?? []) [...(c.js ?? []), ...(c.css ?? [])].forEach(add);
  for (const w of m.web_accessible_resources ?? []) (w.resources ?? []).forEach(add);
  return [...refs];
}

const allowed = (f: string) => ALLOWLIST.some((a) => (typeof a === "string" ? a === f : a.test(f)));

async function validate(outDir: string): Promise<string[]> {
  const problems: string[] = [];
  const files = await listFiles(outDir);

  for (const f of files) if (!allowed(f)) problems.push(`file not on allowlist: ${f}`);

  for (const f of files) {
    const buf = await readFile(join(outDir, f));
    for (const needle of FORBIDDEN_STRINGS) if (buf.includes(needle)) problems.push(`"${needle}" found in ${f}`);
    if (KEY_PATTERN.test(buf.toString("utf8"))) problems.push(`API key found in ${f}`);
  }

  let manifest: any;
  try {
    manifest = JSON.parse(await readFile(join(outDir, "manifest.json"), "utf8"));
  } catch {
    return [...problems, "manifest.json missing or not valid JSON"];
  }
  for (const h of manifest.host_permissions ?? []) if (h !== PROXY_ORIGIN) problems.push(`host_permissions entry other than the proxy: ${h}`);
  for (const h of manifest.optional_host_permissions ?? []) if (!BYOK_ORIGINS.includes(h)) problems.push(`optional_host_permissions entry not allowed: ${h}`);
  for (const p of manifest.permissions ?? []) if (p === "<all_urls>" || /^\w+:\/\//.test(p)) problems.push(`host pattern in permissions: ${p}`);
  for (const ref of manifestReferences(manifest)) if (!files.includes(ref)) problems.push(`manifest references a missing file: ${ref}`);
  return problems;
}

async function run(cmd: string[], cwd: string, stdin?: string) {
  const proc = Bun.spawn(cmd, { cwd, stdin: stdin === undefined ? "ignore" : new Blob([stdin]), stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  if (code !== 0) throw new Error(`${cmd[0]} exited ${code}: ${err || out}`);
  return out;
}

export async function listZip(zipPath: string): Promise<string[]> {
  return (await run(["unzip", "-Z1", zipPath], dirname(zipPath))).split("\n").filter(Boolean).sort();
}

export async function buildStore(opts: { src?: string; out?: string } = {}) {
  const root = resolve(import.meta.dir, "..");
  const src = resolve(opts.src ?? join(root, "extension"));
  const outDir = resolve(opts.out ?? join(root, "dist", "store"));
  const zipDir = dirname(outDir);

  if (!(await stat(src).catch(() => null))?.isDirectory()) throw new BuildError([`source directory not found: ${src}`]);

  await rm(outDir, { recursive: true, force: true });
  await mkdir(zipDir, { recursive: true });
  await cp(src, outDir, { recursive: true });

  for (const f of await listFiles(outDir)) {
    if (DEV_FILES.includes(f) || DEV_PATTERNS.some((p) => p.test(f))) await rm(join(outDir, f));
  }

  const manifestPath = join(outDir, "manifest.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8").catch(() => { throw new BuildError(["manifest.json missing in source"]); }));
  stripLocalhost(manifest);
  await writeFile(manifestPath, JSON.stringify(manifest, null, 2) + "\n");

  const problems = await validate(outDir);
  if (problems.length) throw new BuildError(problems);

  const zipPath = join(zipDir, `efatura-rescue-extension-${manifest.version}.zip`);
  await rm(zipPath, { force: true });
  const files = await listFiles(outDir);
  await run(["zip", "-X", "-q", zipPath, "-@"], outDir, files.join("\n") + "\n");

  const zipped = await listZip(zipPath);
  if (JSON.stringify(zipped) !== JSON.stringify(files)) throw new BuildError([`zip contents differ from output dir: ${zipped.join(", ")}`]);
  return { outDir, zipPath, files, version: manifest.version as string };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const outIdx = args.indexOf("--out");
  const out = outIdx >= 0 ? args.splice(outIdx, 2)[1] : undefined;
  try {
    const r = await buildStore({ src: args[0], out });
    console.log(`Built ${basename(r.zipPath)} (${r.files.length} files)\n${r.files.map((f) => `  ${f}`).join("\n")}\n${r.zipPath}`);
  } catch (e) {
    console.error(e instanceof BuildError ? e.message : e);
    process.exit(1);
  }
}
