import { createHash } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { BITS_MAX, leadingZeroBits, solvePow } from "../extension/lib/pow.js";

const id = "11111111-1111-4111-8111-111111111111";
const hash = (challenge: string, nonce: string) => new Uint8Array(createHash("sha256").update(`${challenge}:${id}:${nonce}`).digest());

describe("pow.js", () => {
  test("counts leading zero bits", () => {
    expect(leadingZeroBits(new Uint8Array([0xff]))).toBe(0);
    expect(leadingZeroBits(new Uint8Array([0x01]))).toBe(7);
    expect(leadingZeroBits(new Uint8Array([0x00, 0x10]))).toBe(11);
    expect(leadingZeroBits(new Uint8Array([0, 0]))).toBe(16);
  });

  test("solves bits=8 and the answer checks out against the documented hash", async () => {
    for (const challenge of ["a".repeat(71), "b".repeat(71)]) {
      const nonce = await solvePow({ challenge, installId: id, bits: 8 });
      expect(nonce).not.toBeNull();
      expect(leadingZeroBits(hash(challenge, nonce!))).toBeGreaterThanOrEqual(8);
    }
  });

  test("stops at its time budget when the target is out of reach", async () => {
    const started = Date.now();
    const nonce = await solvePow({ challenge: "c".repeat(71), installId: id, bits: 22, budgetMs: 80 });
    expect(nonce).toBeNull();
    expect(Date.now() - started).toBeLessThan(2000);
  });

  test("the time budget is read from the injected clock, once per batch", async () => {
    let t = 0;
    const calls: string[] = [];
    const nonce = await solvePow({
      challenge: "d".repeat(71),
      installId: id,
      bits: 22,
      budgetMs: 100,
      batch: 4,
      now: () => (t += 40),
      digest: async (text: string) => (calls.push(text), new Uint8Array(32).fill(255).buffer),
    });
    expect(nonce).toBeNull();
    expect(calls.length % 4).toBe(0);
    expect(calls.length).toBeLessThanOrEqual(8);
  });

  test("refuses targets above the honest maximum without hashing", async () => {
    expect(await solvePow({ challenge: "e".repeat(71), installId: id, bits: BITS_MAX + 1 })).toBeNull();
    expect(await solvePow({ challenge: "e".repeat(71), installId: id, bits: -1 })).toBeNull();
  });
});
