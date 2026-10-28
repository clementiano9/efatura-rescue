// Proof of work for the install pass (see "Proxy API contract" in ARCHITECTURE.md): find a nonce so that
// SHA-256(challenge ":" installId ":" nonce) starts with at least `bits` zero bits.
export const BITS_MAX = 22;

const encoder = new TextEncoder();

export function leadingZeroBits(bytes) {
  let bits = 0;
  for (const byte of bytes) {
    if (byte === 0) {
      bits += 8;
      continue;
    }
    return bits + Math.clz32(byte) - 24;
  }
  return bits;
}

const sha256 = (text) => crypto.subtle.digest("SHA-256", encoder.encode(text));

// Hashes `batch` nonces per round, so the service worker yields between rounds. Returns the nonce as a string, or null when
// the time budget runs out or the target is too hard to be honest.
export async function solvePow({ challenge, installId, bits, budgetMs = 30_000, batch = 256, now = Date.now, digest = sha256 }) {
  if (!Number.isInteger(bits) || bits < 0 || bits > BITS_MAX) return null;
  const started = now();
  for (let base = 0; now() - started < budgetMs; base += batch) {
    const nonces = Array.from({ length: batch }, (_, i) => String(base + i));
    const hashes = await Promise.all(nonces.map((n) => digest(`${challenge}:${installId}:${n}`)));
    const hit = hashes.findIndex((h) => leadingZeroBits(new Uint8Array(h)) >= bits);
    if (hit >= 0) return nonces[hit];
  }
  return null;
}
