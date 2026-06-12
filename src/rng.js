// Tiny deterministic PRNG so stochastic tools (scatter/noise) are reproducible
// from a seed. Texture work needs to be able to re-run a scatter and get the
// same grain — a non-deterministic Math.random would make that impossible.

/**
 * mulberry32: a fast, well-distributed 32-bit seeded generator.
 * @param {number} seed any integer; coerced to uint32
 * @returns {() => number} returns floats in [0, 1)
 */
export function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Pick an index into `weights` proportional to its weight, using r in [0,1).
 * Falls back to uniform when weights are absent or sum to zero.
 * @param {number} r
 * @param {number} n number of choices
 * @param {number[]} [weights] length n
 * @returns {number} 0..n-1
 */
export function weightedPick(r, n, weights) {
  if (!weights || weights.length !== n) return Math.min(n - 1, Math.floor(r * n));
  let total = 0;
  for (const w of weights) total += Math.max(0, w);
  if (total <= 0) return Math.min(n - 1, Math.floor(r * n));
  let acc = r * total;
  for (let i = 0; i < n; i++) {
    acc -= Math.max(0, weights[i]);
    if (acc < 0) return i;
  }
  return n - 1;
}
