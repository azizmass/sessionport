/** How many positions of a repeated value are tried per element; keeps the worst case linear. */
const MAX_CANDIDATES = 16;

interface Link {
  i: number;
  j: number;
  prev?: Link;
}

/**
 * Longest common subsequence as index pairs (Hunt–Szymanski): O(n log n) time and
 * linear memory, and values found on one side only cost nothing. Undefined never matches.
 * shortcut: a value repeated over 16 times is matched only near the same relative
 * position, so the result can be slightly shorter than optimal on very repetitive input.
 */
export function lcs(a: (string | undefined)[], b: (string | undefined)[]): [number, number][] {
  const head: [number, number][] = [];
  const tail: [number, number][] = [];
  let start = 0;
  let endA = a.length;
  let endB = b.length;
  while (start < endA && start < endB && a[start] !== undefined && a[start] === b[start]) {
    head.push([start, start]);
    start++;
  }
  while (endA > start && endB > start && a[endA - 1] !== undefined && a[endA - 1] === b[endB - 1]) {
    tail.push([--endA, --endB]);
  }

  const positions = new Map<string, number[]>();
  for (let j = start; j < endB; j++) {
    const value = b[j];
    if (value === undefined) continue;
    const seen = positions.get(value);
    if (seen) seen.push(j);
    else positions.set(value, [j]);
  }

  // tails[k] ends the common subsequence of length k + 1 that stops earliest in b.
  const tails: Link[] = [];
  const scale = (endB - start) / (endA - start || 1);
  for (let i = start; i < endA; i++) {
    const value = a[i];
    const all = value === undefined ? undefined : positions.get(value);
    if (!all) continue;
    let from = 0;
    if (all.length > MAX_CANDIDATES) {
      const near = lowerBound(all.length, (k) => all[k] >= start + (i - start) * scale);
      from = Math.min(Math.max(0, near - MAX_CANDIDATES / 2), all.length - MAX_CANDIDATES);
    }
    // Descending, so one element of a is never used twice.
    for (let c = Math.min(all.length, from + MAX_CANDIDATES) - 1; c >= from; c--) {
      const j = all[c];
      const k = lowerBound(tails.length, (t) => tails[t].j >= j);
      if (k < tails.length && tails[k].j === j) continue;
      tails[k] = { i, j, prev: tails[k - 1] };
    }
  }

  const middle: [number, number][] = [];
  for (let link: Link | undefined = tails[tails.length - 1]; link; link = link.prev) {
    middle.push([link.i, link.j]);
  }
  return [...head, ...middle.reverse(), ...tail.reverse()];
}

/** First index in [0, length) for which `test` holds, else length. `test` must be monotonic. */
function lowerBound(length: number, test: (index: number) => boolean): number {
  let low = 0;
  let high = length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (test(mid)) high = mid;
    else low = mid + 1;
  }
  return low;
}
