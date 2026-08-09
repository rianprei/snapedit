'use strict';

// Myers diff over arrays of lines. O(ND) time, trace O(ND) worst-case.
// Produces an edit script:
//   [{t:'eq', base:[bs,be), ours:[os,oe)}] identical runs,
//   [{t:'chg', base:[bs,be), ours:[os,oe)}] replacement runs (either side empty ok).

export function diff(base, ours) {
  const N = base.length, M = ours.length;
  if (N === 0 && M === 0) return [];
  if (N === 0) return [{ t: 'chg', base: [0, 0], ours: [0, M] }];
  if (M === 0) return [{ t: 'chg', base: [0, N], ours: [0, 0] }];

  const max = N + M;
  const off = max + 1;
  const W = 2 * max + 3;

  // trace[d]: furthest-x array V for distance d (k-indexed, stored off+k).
  // trace[d][off + k] = x => reaching (x, x-k) with d edits.
  const trace = [];
  let endD = -1;

  outer:
  for (let d = 0; d <= max; d++) {
    const v = new Int32Array(W); // this layer's snapshot
    for (let k = -d; k <= d; k += 2) {
      let x;
      if (k === -d || (k !== d && trace[d - 1] && trace[d - 1][off + k - 1] < trace[d - 1][off + k + 1])) {
        x = trace[d - 1] ? trace[d - 1][off + k + 1] : 0;
        // down: extend from a point reached with (d-1) edits
      } else {
        x = (trace[d - 1] ? trace[d - 1][off + k - 1] : 0) + 1;
      }
      let y = x - k;
      while (x < N && y < M && base[x] === ours[y]) { x++; y++; }
      v[off + k] = x;
      if (x >= N && y >= M) { endD = d; break outer; }
    }
    trace.push(v);
  }
  // note: trace[d] corresponds to V after d*edits (one per loop push).
  // The final layer (endD) already added its own v.

  // ---- backtrack: walk from (N,M) to (0,0) ----
  const moves = []; // ['eq'|'del'|'ins', idx...]
  let x = N, y = M;

  // trace[endD] exists; use V[d-1] for each step.
  for (let d = endD; d >= 1; d--) {
    const vPrev = trace[d - 1]; // layer d-1 snapshot (0 if missing)
    const k = x - y;
    const down = (k === -d || (k !== d && (vPrev ? vPrev[off + k - 1] : 0) < (vPrev ? vPrev[off + k + 1] : 0)));
    const prevK = down ? k + 1 : k - 1;
    const prevX = vPrev ? vPrev[off + prevK] : 0;
    const prevY = prevX - prevK;

    // unwind snake: matches are eq moves
    while (x > prevX && y > prevY) { moves.push(['eq', x - 1, y - 1]); x--; y--; }

    if (x > prevX) {
      moves.push(['del', x - 1]); // consumed a base-only move ('right')
      x--;
    } else if (y > prevY) {
      moves.push(['ins', y - 1]); // consumed an ours-only move ('down')
      y--;
    }
    x = prevX;
    y = prevY;
  }
  // remaining d=0: diagonal matches only (they are real matches)
  while (x > 0 && y > 0 && base[x - 1] === ours[y - 1]) { moves.push(['eq', x - 1, y - 1]); x--; y--; }
  while (x > 0) { moves.push(['del', x - 1]); x--; }
  while (y > 0) { moves.push(['ins', y - 1]); y--; }

  moves.reverse();

  // ---- fold the move list into runs ----
  const ops = [];
  const run = [];
  let bpos = 0;
  function flush() {
    if (run.length === 0) return;
    let bs = null, be = null, os = null, oe = null;
    for (const [t, a] of run) {
      if (t === 'del') { bs = bs === null ? a : bs; be = a + 1; }
      if (t === 'ins') { os = os === null ? a : os; oe = a + 1; }
    }
    if (bs === null) { bs = bpos; be = bpos; } // pure insert: anchor at current base position
    if (os === null) { os = 0; oe = 0; }
    ops.push({ t: 'chg', base: [bs, be], ours: [os, oe] });
    run.length = 0;
  }
  let i = 0;
  while (i < moves.length) {
    if (moves[i][0] === 'eq') {
      flush(bpos);
      const a = moves[i][1];
      const os0 = moves[i][2];
      let lastA = a;
      let os1 = os0;
      while (i < moves.length && moves[i][0] === 'eq') {
        lastA = moves[i][1];
        os1 = moves[i][2];
        i++;
      }
      bpos = lastA + 1;
      ops.push({ t: 'eq', base: [a, lastA + 1], ours: [os0, os1 + 1] });
    } else {
      if (moves[i][0] === 'del') bpos = moves[i][1] + 1;
      run.push(moves[i]);
      i++;
    }
  }
  flush(bpos);
  return ops;
}