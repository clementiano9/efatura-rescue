import { afterAll, beforeEach, describe, expect, test } from "bun:test";

const store: Record<string, any> = {};
let permitted = true;
(globalThis as any).chrome = {
  storage: {
    local: {
      get: async (keys: any) => {
        const list = typeof keys === "string" ? [keys] : keys;
        return Object.fromEntries(list.filter((k: string) => k in store).map((k: string) => [k, store[k]]));
      },
      set: async (obj: any) => void Object.assign(store, obj),
    },
  },
  permissions: { contains: async () => permitted },
};

const byok = await import("../extension/lib/byok.js");
const payload = { v: 1, nif: "500000001", vatShares: { "23": 1 }, exempt: false, history: {} };
const realFetch = globalThis.fetch;
const calls: string[] = [];

const stubFetch = (handler: (url: string) => any) => {
  (globalThis as any).fetch = async (url: string) => {
    calls.push(String(url));
    const { status = 200, body } = handler(String(url));
    return new Response(JSON.stringify(body), { status });
  };
};
const jev = (choice: string, confidence = 0.95) => ({ answers: { category: { choice, probabilities: { [choice]: confidence }, confidence } } });

afterAll(() => {
  delete (globalThis as any).chrome;
  (globalThis as any).fetch = realFetch;
});

beforeEach(() => {
  for (const k of Object.keys(store)) delete store[k];
  calls.length = 0;
  permitted = true;
  (globalThis as any).fetch = realFetch;
});

describe("own keys", () => {
  test("off unless the setting is on and the browser granted the hosts", async () => {
    expect(await byok.isEnabled()).toBe(false);
    store.byok = true;
    expect(await byok.isEnabled()).toBe(true);
    permitted = false;
    expect(await byok.isEnabled()).toBe(false);
  });

  test("no key means no call", async () => {
    stubFetch(() => ({ body: {} }));
    expect(await byok.decideByok(payload)).toMatchObject({ ok: false, reason: "byokMissing" });
    expect(calls).toEqual([]);
  });

  test("a confident answer for an unknown merchant is returned and the merchant is queued", async () => {
    store.jevKey = "sk-or-v1-" + "a".repeat(64);
    stubFetch(() => ({ body: jev("C03") }));
    const res: any = await byok.decideByok(payload);
    expect(res).toMatchObject({ ok: true, code: "C03", action: "auto", caeKnown: false, newMerchant: true });
    expect(calls[0]).toBe("https://openrouter.ai/api/v1/systemone");
    expect(store.nifQueue).toEqual(["500000001"]);
  });

  test("a code outside the 16 categories is rejected", async () => {
    store.jevKey = "sk-or-v1-" + "a".repeat(64);
    stubFetch(() => ({ body: jev("C77") }));
    expect(await byok.decideByok(payload)).toMatchObject({ ok: false, reason: "bad_response" });
  });

  test("a Jev error leaves the row unanswered", async () => {
    store.jevKey = "key";
    stubFetch(() => ({ status: 500, body: {} }));
    expect(await byok.decideByok(payload)).toMatchObject({ ok: false, reason: "upstream" });
  });

  test("the nif.pt queue resolves a merchant and reports it, and the next decision uses its activity", async () => {
    store.byok = true;
    store.nifptKey = "nifkey";
    store.jevKey = "key";
    store.nifQueue = ["500000001"];
    stubFetch(() => ({ body: { result: "success", records: { "500000001": { title: "Ginásio X", cae: "93130", activity: "Gym" } } } }));
    const resolved: string[] = [];
    await byok.processNifQueue((nif: string) => resolved.push(nif));
    expect(resolved).toEqual(["500000001"]);
    expect(store["nif:500000001"].caes).toEqual(["93130"]);
    expect(store.nifQueue).toEqual([]);
    stubFetch(() => ({ body: jev("C11") }));
    const res: any = await byok.decideByok(payload);
    expect(res).toMatchObject({ ok: true, caeKnown: true, action: "ask", guarded: true });
  });

  test("the queue does nothing when the setting is off", async () => {
    store.nifQueue = ["500000001"];
    store.nifptKey = "k";
    stubFetch(() => ({ body: {} }));
    await byok.processNifQueue();
    expect(calls).toEqual([]);
  });
});
