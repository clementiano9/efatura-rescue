import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BuildError, PROXY_ORIGIN, buildStore, listZip } from "../scripts/build-store.ts";

const MANIFEST = {
  manifest_version: 3,
  name: "e-Fatura Rescue",
  version: "9.9.9",
  permissions: ["storage"],
  host_permissions: [PROXY_ORIGIN],
  background: { service_worker: "background.js", type: "module" },
  content_scripts: [
    {
      matches: ["https://faturas.portaldasfinancas.gov.pt/resolverListaPendenciasAdquirente*", "http://localhost:3210/fixture/*"],
      js: ["content.js"],
    },
  ],
  web_accessible_resources: [
    { resources: ["lib/logic.js"], matches: ["https://faturas.portaldasfinancas.gov.pt/*", "http://localhost:3210/*"] },
  ],
  options_page: "options.html",
  icons: { "16": "icons/icon-16.png" },
};

const STORE_FILES = ["background.js", "content.js", "icons/icon-16.png", "lib/logic.js", "manifest.json", "options.html", "options.js"];

let dir: string;
let src: string;
let out: string;

async function put(rel: string, content: string | Uint8Array) {
  const p = join(src, rel);
  await mkdir(join(p, ".."), { recursive: true });
  await writeFile(p, content);
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "build-store-"));
  src = join(dir, "extension");
  out = join(dir, "dist", "store");
  await put("manifest.json", JSON.stringify(MANIFEST, null, 2));
  for (const f of ["background.js", "content.js", "options.js", "lib/logic.js"]) await put(f, `export const x = "${f}";\n`);
  await put("options.html", "<!doctype html><title>Settings</title>");
  await put("icons/icon-16.png", new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]));
  await put("config.local.json", '{"typesafeKey":"sk-or-v1-abc"}');
  await put("sync-keys.ts", "console.log(1)");
  await put("README.md", "dev notes http://localhost:3210");
  await put("lib/fixture-nifs.json", "{}");
  await put("manifest.dev.json", JSON.stringify({ ...MANIFEST, host_permissions: ["http://localhost:3210/*"] }));
});

afterEach(() => rm(dir, { recursive: true, force: true }));

const failure = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(BuildError);
    return (e as BuildError).problems.join("\n");
  }
  throw new Error("build should have failed");
};

describe("build-store", () => {
  test("drops dev files and every localhost match from the manifest", async () => {
    const r = await buildStore({ src, out });
    for (const f of ["config.local.json", "sync-keys.ts", "README.md", "lib/fixture-nifs.json", "manifest.dev.json"]) {
      expect(existsSync(join(out, f))).toBe(false);
    }
    const m = JSON.parse(await readFile(join(out, "manifest.json"), "utf8"));
    expect(JSON.stringify(m)).not.toContain("localhost");
    expect(m.content_scripts[0].matches).toEqual(["https://faturas.portaldasfinancas.gov.pt/resolverListaPendenciasAdquirente*"]);
    expect(m.web_accessible_resources[0].matches).toEqual(["https://faturas.portaldasfinancas.gov.pt/*"]);
    expect(r.version).toBe("9.9.9");
  });

  test("the source directory is left untouched", async () => {
    await buildStore({ src, out });
    expect(existsSync(join(src, "config.local.json"))).toBe(true);
    expect(await readFile(join(src, "manifest.json"), "utf8")).toContain("localhost");
  });

  test("the zip lists exactly the allowlisted files", async () => {
    const r = await buildStore({ src, out });
    expect(r.zipPath).toBe(join(dir, "dist", "efatura-rescue-extension-9.9.9.zip"));
    expect(await listZip(r.zipPath)).toEqual(STORE_FILES);
  });

  test("fails when a key-like string is injected", async () => {
    await put("content.js", `const k = "sk-or-v1-${"deadbeef".repeat(8)}";`);
    expect(await failure(buildStore({ src, out }))).toContain("API key found in content.js");
  });

  test("fails when localhost is injected into code", async () => {
    await put("background.js", 'fetch("http://localhost:8787/v1/decide");');
    expect(await failure(buildStore({ src, out }))).toContain('"localhost" found in background.js');
  });

  test("fails on a host_permission other than the proxy", async () => {
    await put("manifest.json", JSON.stringify({ ...MANIFEST, host_permissions: [PROXY_ORIGIN, "https://openrouter.ai/*"] }));
    expect(await failure(buildStore({ src, out }))).toContain("https://openrouter.ai/*");
  });

  test("fails on a file that is not on the allowlist", async () => {
    await put("lib/debug.js", "export {}");
    expect(await failure(buildStore({ src, out }))).toContain("file not on allowlist: lib/debug.js");
  });

  test("fails when the manifest references a file that is missing", async () => {
    await rm(join(src, "options.html"));
    expect(await failure(buildStore({ src, out }))).toContain("missing file: options.html");
  });
});
