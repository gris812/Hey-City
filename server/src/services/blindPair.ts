export function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state += 0x6d2b79f5;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
export function blindPair<L extends string = 'heycity', R extends string = 'gemini'>(
  left: string,
  right: string,
  seed: number,
  labels: [L, R] = ['heycity' as L, 'gemini' as R],
): {
  answers: { A: string; B: string };
  mapping: { A: L | R; B: L | R };
} {
  return seededRandom(seed)() < 0.5
    ? { answers: { A: left, B: right }, mapping: { A: labels[0], B: labels[1] } }
    : {
        answers: { A: right, B: left },
        mapping: { A: labels[1], B: labels[0] },
      };
}
