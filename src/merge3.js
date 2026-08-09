'use strict';

// 3-way merge specialized to our snapshot contract:
//   base = snapshot lines (immutable, content-addressed)
//   ours = current live file content lines
//   hunk [from,to) (0-based, base coordinates) replaced by patchLines
//
// Anchoring is base-coordinate only: line numbers in the agent's request
// describe the *snapshot*, never the live file. We diff(base, ours).
// Any live change overlapping the hunk base-region with *different content*
// is a conflict (explicitly reported). If live changes only touch regions
// outside the hunk, they are preserved exactly — prior insertions shift live
// line numbers but the merge maps everything through base coordinates, so
// stale line numbers cannot silently misapply.

import { diff } from './diff.js';

export function merge3(base, ours, from, to, patchLines) {
  const ops = diff(base, ours);
  const conflicts = [];

  // ---- classify overlap of each live change with the hunk ----
  for (const op of ops) {
    if (op.t === 'eq') continue;
    const [bs, be] = op.base;
    const [os, oe] = op.ours;
    const overlapStart = Math.max(bs, from);
    const overlapEnd = Math.min(be, to);
    if (overlapStart >= overlapEnd) {
      // Pure insertion anchored strictly inside the patched region: the live
      // file has content between two base lines that the patch replaces —
      // placing it before/after is ambiguous, so report a conflict rather
      // than risk silently moving or dropping it.
      if (op.t === 'chg' && bs === be && os < oe && bs > from && bs < to) {
        conflicts.push({
          base: [bs + 1, bs],
          ours: [os + 1, oe],
          ours_preview: ours.slice(os, oe).join('\n').slice(0, 160),
          patch_preview: 'patch replaces lines [' + (from + 1) + '..' + to + ']',
          kind: 'insert_anchored_inside_hunk',
        });
      }
      continue; // no base overlap -> safe
    }

    // Overlap in base. Compare the content of ours vs the patch over the
    // overlapping base window (1:1, since all lines are units).
    // A disproportional op (base span != ours span) cannot be projected 1:1;
    // claiming equality there risks silently skipping the patch, so conflict.
    if (be - bs !== oe - os) {
      conflicts.push({
        base: [Math.max(bs, from) + 1, Math.min(be, to)],
        ours: [os + 1, oe],
        ours_preview: ours.slice(os, oe).join('\n').slice(0, 160),
        patch_preview: 'patch replaces lines [' + (from + 1) + '..' + to + ']',
        kind: 'overlap_content_differs',
      });
      continue;
    }
    const oursSlice = ours.slice(os + (overlapStart - bs), os + (overlapStart - bs) + (overlapEnd - overlapStart));
    const patchSlice = patchLines.slice(overlapStart - from, overlapEnd - from);
    if (oursSlice.join('\n') !== patchSlice.join('\n')) {
      conflicts.push({
        base: [overlapStart + 1, overlapEnd],
        ours: [os + (overlapStart - bs) + 1, os + (overlapStart - bs) + (overlapEnd - overlapStart)],
        ours_preview: oursSlice.join('\n').slice(0, 160),
        patch_preview: patchSlice.join('\n').slice(0, 160),
        kind: 'overlap_content_differs',
      });
      continue;
    }
    // Equal content on the overlap: live change *also* made the edit the
    // agent wants; everything outside the overlap must still be applied by
    // the live change (not by the hunk). Save the op for the build step.
    op._cleanOverlap = true;
  }
  if (conflicts.length > 0) return { ok: false, conflicts, lines: null };

  // ---- build the merged file ----
  // Strategy: replay base line by line, emitting:
  //   * outside the hunk: live change content if the base region there was
  //     changed (op), else the base line;
  //   * inside the hunk: the patch lines.
  // Base positions stay meaningful; live insertions shift the live index,
  // never the merge positions.
  const result = [];
  const inserts = ops.filter(o => o.t === 'chg' && o.base[0] === o.base[1] && o.ours[0] < o.ours[1]);
  const opAt = (b) => ops.find(o => o.t === 'chg' && o.base[0] <= b && b < o.base[1]);
  const emitInserts = (b) => {
    for (let i = inserts.length - 1; i >= 0; i--) {
      const op = inserts[i];
      if (op.base[0] === b) {
        for (let k = op.ours[0]; k < op.ours[1]; k++) result.push(ours[k]);
        inserts.splice(i, 1);
      }
    }
  };

  emitInserts(0);
  let b = 0;
  while (b < base.length) {
    if (b >= from && b < to) {
      for (const l of patchLines) result.push(l);
      b = to;
      emitInserts(b);
      continue;
    }
    const op = opAt(b);
    if (!op) {
      result.push(base[b]);
      b++;
      emitInserts(b);
      continue;
    }
    const [bs, be] = op.base;
    const [os, oe] = op.ours;
    for (let k = os; k < oe; k++) result.push(ours[k]);
    b = be;
  }
  emitInserts(base.length);
  if (from >= base.length) { for (const l of patchLines) result.push(l); }

  return { ok: true, conflicts: [], lines: result };
}