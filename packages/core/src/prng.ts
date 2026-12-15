/**
 * Deterministic Mulberry32 PRNG.
 *
 * The fuzzer must be reproducible across machines and runs: a witness found
 * with seed 42 on a laptop must be found with seed 42 in CI.
 */

/** Create a raw Mulberry32 step function returning floats in [0, 1). */
export function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Object wrapper with convenience helpers used by the fuzzer. */
export class Prng {
  private state: number;

  constructor(seed: number) {
    this.state = seed >>> 0;
  }

  /** Float in [0, 1). */
  next(): number {
    this.state = (this.state + 0x6d2b79f5) >>> 0;
    let t = this.state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  /** Integer in [min, max] inclusive. */
  int(min: number, max: number): number {
    if (!Number.isFinite(min) || !Number.isFinite(max)) {
      throw new Error(`Prng.int requires finite bounds, got ${min}..${max}`);
    }
    const lo = Math.ceil(Math.min(min, max));
    const hi = Math.floor(Math.max(min, max));
    if (hi < lo) return lo;
    return lo + Math.floor(this.next() * (hi - lo + 1));
  }

  /** Boolean with the given probability of being true. */
  bool(probability = 0.5): boolean {
    return this.next() < probability;
  }

  /** Pick a uniformly random element. Throws on an empty array. */
  pick<T>(items: readonly T[]): T {
    if (items.length === 0) {
      throw new Error('Prng.pick requires a non-empty array');
    }
    const item = items[this.int(0, items.length - 1)];
    if (item === undefined) {
      throw new Error('Prng.pick selected an undefined element');
    }
    return item;
  }

  /** Fisher-Yates shuffle. Returns a new array; does not mutate the input. */
  shuffle<T>(items: readonly T[]): T[] {
    const out = [...items];
    for (let i = out.length - 1; i > 0; i -= 1) {
      const j = this.int(0, i);
      const a = out[i];
      const b = out[j];
      if (a === undefined || b === undefined) continue;
      out[i] = b;
      out[j] = a;
    }
    return out;
  }
}

/** Alias matching the PRNG's canonical name. */
export { Prng as Mulberry32 };
