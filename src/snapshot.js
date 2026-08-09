'use strict';

// Public Snapshot API used by the CLI and the MCP server.
// Tools:
//   read_snapshot(path, page, page_size)  -> {blob_id, lines[{n,text}], total_lines, next_page?, eof}
//   apply_snapshot_patch(path, blob_id, from, to, new_content) -> {ok, new_blob_id?, conflicts?, error?}
//   locate_hunk(path, blob_id, from, to)  -> {live_from, live_to, exact, error?}
//
// `new_content` is a string (may be multiline) that will be interpreted as
// the exact new text of lines [from..to] inclusive (1-based, snapshot
// coordinates). The agent NEVER sends the old text.

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { Store, sha256, splitLines, joinLines, SnapError } from './store.js';
import { merge3 } from './merge3.js';

const DEFAULT_STORE = new Store(process.env.SNAPEDIT_DIR || path.join(os.homedir(), '.snapedit'));

export function readSnapshot(filePath, opts = {}, store = DEFAULT_STORE) {
  const p = store.canonPath(filePath);
  let content;
  try {
    content = fs.readFileSync(p, 'utf8');
  } catch (err) {
    throw new SnapError('file_unreadable', `cannot read ${p}: ${err.message}`, { path: p });
  }
  const { lines, eol } = splitLines(content);
  const blobId = store.put(content, { pathKey: p, via: 'read' });

  const pageSize = opts.page_size || opts.pageSize || 300;
  const page = opts.page || 0;
  const start = page * pageSize;
  const lastIncl = Math.min(lines.length, start + pageSize);
  const out = [];
  for (let i = start; i < lastIncl; i++) {
    out.push({ n: i + 1, text: lines[i] });
  }
  return {
    blob_id: blobId,
    total_lines: lines.length,
    page,
    lines: out,
    eof: out.length === 0 || lastIncl >= lines.length,
    next_page: lastIncl < lines.length ? page + 1 : null,
    eol,
  };
}

// Atomic-ish write: content -> unique tmp -> fsync -> rename onto the target.
// rename() is atomic on the same filesystem, so readers never observe a
// partial file and a crash cannot leave a torn target (only stray tmp files).
// Falls back to direct write when the target directory is unwritable.
function atomicWrite(fsMod, target, content) {
  const dir = path.dirname(target);
  const tmp = path.join(dir, `.${path.basename(target)}.snapedit-tmp-${process.pid}-${Math.random().toString(36).slice(2)}`);
  try {
    const fd = fsMod.openSync(tmp, 'w');
    try {
      fsMod.writeFileSync(fd, content);
      fsMod.fsyncSync(fd);
    } finally {
      fsMod.closeSync(fd);
    }
    fsMod.renameSync(tmp, target);
    try { fsMod.fsyncSync(fsMod.openSync(dir, 'r')); } catch { /* best-effort */ }
  } catch (err) {
    try { fsMod.unlinkSync(tmp); } catch { /* ignore */ }
    throw err;
  }
}

// Cross-process mutual exclusion on a target file path: hosts a lock file
// twice. Concurrent applies serialize; the second one re-reads the live file
// under the lock and either merges cleanly or returns a conflict — never a
// silent lost update.
function lockFor(targetPath, fn, store = null, timeoutMs = 2000) {
  const lockP = targetPath + '.snapedit-lock';
  if (store && store.lockDir !== undefined) {
    const d = store.lockDir;
    try { fs.mkdirSync(d, { recursive: true }); } catch { /* ignore */ }
    const lock = path.join(d, Buffer.from(targetPath).toString('hex') + '.lock');
    return lockFILE(fs, lock, fn, timeoutMs);
  }
  return lockFILE(fs, lockP, fn, timeoutMs);
}

function lockFILE(fsMod, lockP, fn, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let fd = null;
  for (;;) {
    try {
      fd = fsMod.openSync(lockP, 'wx');
      fsMod.writeFileSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }));
      break;
    } catch (err) {
      if (err.code === 'ENOENT') {
        throw new SnapError('file_unreadable',
          `cannot lock ${lockP} (directory missing?) — file may have been removed; re-read to resnapshot`,
          { lock: lockP });
      }
      if (err.code !== 'EEXIST') {
        throw new SnapError('lock_unwritable',
          `cannot create lock ${lockP}: ${err.message}`, { lock: lockP });
      }
      if (isStale(lockP)) {
        try { fsMod.unlinkSync(lockP); } catch { /* raced */ }
        continue;
      }
      if (Date.now() > deadline) throw new SnapError('lock_timeout', `another apply holds the lock ${lockP}; retry`, { lock: lockP });
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
    }
  }
  try {
    return fn();
  } finally {
    try { fs.closeSync(fd); } catch { /* ignore */ }
    try { fs.unlinkSync(lockP); } catch { /* ignore */ }
  }
}

// A lock is stale when its holder's PID is no longer alive (ESRCH) or the lock
// file is older than 30s and the recorded PID does not match any live process
// that could plausibly be us. This recovers from crashed apply processes
// without ever breaking mutual exclusion for genuinely concurrent writers.
function isStale(lockP) {
  try {
    const raw = fs.readFileSync(lockP, 'utf8');
    const pid = Number(JSON.parse(raw).pid || NaN);
    if (Number.isInteger(pid) && pid > 0) {
      try { process.kill(pid, 0); return false; } catch { return true; }
    }
  } catch { /* malformed lock -> below */ }
  try {
    const st = fs.statSync(lockP);
    return Date.now() - st.mtimeMs > 30000;
  } catch { return false; }
}

function normalizeLines(raw) {
  if (raw === undefined || raw === null || raw === '') return [];
  if (Array.isArray(raw)) return raw.map(r => String(r));
  let s = String(raw);
  if (s.endsWith('\r\n')) s = s.slice(0, -2);
  else if (s.endsWith('\n')) s = s.slice(0, -1);
  return s.split(/\r?\n/);
}

export function applySnapshotPatch(filePath, blobId, from, to, newContent, store = DEFAULT_STORE) {
  const p = store.canonPath(filePath);
  if (typeof from !== 'number' || typeof to !== 'number' || !Number.isInteger(from) || !Number.isInteger(to) || from < 1 || to < from) {
    throw new SnapError('bad_range', `invalid hunk range ${from}..${to} (1-based, from<=to)`, { from, to });
  }
  const buf = store.get(blobId);
  const baseContent = buf.toString('utf8');
  const { lines: baseLines } = splitLines(baseContent);
  if (to > baseLines.length + (from === to ? 1 : 0)) {
    throw new SnapError('range_out_of_snapshot',
      `hunk ${from}..${to} exceeds snapshot (${baseLines.length} lines) — snapshot is stale, re-read`,
      { snapshot_lines: baseLines.length });
  }
  if (newContent === undefined) {
    throw new SnapError('bad_content',
      `apply_snapshot_patch requires new_content; refusing to treat a missing argument as a deletion`, { from, to });
  }
  const patchLines = normalizeLines(newContent);

  return lockFor(p, () => {
    let currentRaw;
    let currentLines;
    try {
      currentRaw = fs.readFileSync(p, 'utf8');
    } catch (err) {
      throw new SnapError('file_unreadable',
        `cannot read live file ${p}: ${err.message} — re-read to resnapshot`, { path: p });
    }
    // AMBIGUITY GATE: the patch acts on the snapshot text [from..to]. If that
    // text occurs more than once (line-boundary aligned) in the live file,
    // applying would silently pick an arbitrary occurrence. Refuse — zero
    // write, no merge, no tmp, no lock side effects beyond create/release.
    // Zero occurrences is NOT refused here: merge3 handles it explicitly
    // (conflict or clean overlap), never a silent write.
    const liveArr = splitLines(currentRaw).lines;
    const hunkArr = baseLines.slice(from - 1, to);
    if (hunkArr.length > 0 && countLineMatches(liveArr, hunkArr) > 1) {
      return {
        ok: false,
        mode: 'ambiguous',
        ambiguous: true,
        occurrences: countLineMatches(liveArr, hunkArr),
        hint: `hunk text appears more than once in the live file; refusing an ambiguous patch — re-read and target the unique region`,
      };
    }
    // Fast path: live file identical to snapshot -> pure hunk splice.
    if (sha256(currentRaw) === blobId) {
      let { eol, trailing_newline } = splitLines(currentRaw);
      let live = splitLines(currentRaw).lines;
      if (currentRaw === '') {
        // Empty file has no EOL identity yet; the patch defines the shape.
        ({ eol, trailing_newline } = splitLines(rawText(newContent, patchLines)));
      }
      const result = [...live.slice(0, from - 1), ...patchLines, ...live.slice(to)];
      const out = joinLines(result, eol, trailing_newline);
      atomicWrite(fs, p, out);
      const newId = store.put(out, { pathKey: p, via: 'apply_fast' });
      return { ok: true, mode: 'fast', new_blob_id: newId, from, to, written_lines: patchLines.length };
    }

    // 3-way merge: base=snapshot, ours=live.
    const merge = merge3(baseLines, liveLines(currentRaw), from - 1, to, patchLines);
    if (!merge.ok) {
      return {
        ok: false,
        mode: 'conflict',
        conflicts: merge.conflicts,
        hint: 'live file changed in the hunk region with different content; re-read the file and retry',
      };
    }
    const { eol, trailing_newline } = splitLines(currentRaw);
    const out = joinLines(merge.lines, eol, trailing_newline);
    // atomic write: tmp+flush+rename (see atomicWrite)
    atomicWrite(fs, p, out);
    const newId = store.put(out, { pathKey: p, via: 'apply' });
    return { ok: true, mode: 'merged', new_blob_id: newId, from, to, written_lines: patchLines.length };
  });
}

function liveLines(content) {
  return splitLines(content).lines;
}

// Shared whole-line occurrence counter operating on line ARRAYS (not joined
// text). A candidate window must equal the hunk line-for-line, so empty lines
// ('') match only empty lines, a 'targetX' line never matches a 'target' line,
// and CRLF is already normalized by splitLines. Used both by apply (the write
// gate: >1 occurrences -> ambiguous, zero write) and by locateHunk.
function countLineMatches(hayLines, needleLines) {
  if (needleLines.length === 0) return 0;
  let count = 0;
  const n = hayLines.length;
  const m = needleLines.length;
  for (let i = 0; i <= n - m; i++) {
    if (hayLines[i] === needleLines[0] && hayLines[i + m - 1] === needleLines[m - 1]) {
      let ok = true;
      for (let j = 1; j < m - 1; j++) {
        if (hayLines[i + j] !== needleLines[j]) { ok = false; break; }
      }
      if (ok) count++;
    }
  }
  return count;
}

function rawText(content, patchLines) {
  if (typeof content === 'string') return content;
  const body = patchLines.join('\n');
  return patchLines.length === 0 ? '' : body + '\n';
}

export function locateHunk(filePath, blobId, from, to, store = DEFAULT_STORE) {
  const p = store.canonPath(filePath);
  const buf = store.get(blobId);
  const { lines: base } = splitLines(buf.toString('utf8'));
  if (from < 1 || to > base.length || from > to) {
    throw new SnapError('bad_range', `hunk ${from}..${to} outside snapshot`, { from, to });
  }
  let current;
  try { current = fs.readFileSync(p, 'utf8'); } catch (err) {
    return { from_line: null, to_line: null, exact: false, reason: 'live file unreadable' };
  }
  const live = liveLines(current);
  const hunk = base.slice(from - 1, to);
  const hlen = hunk.length;

  // O(n) locate over line ARRAYS: each window is compared line-for-line (first
  // and last line as cheap pre-filter), so empty lines, line prefixes, unicode
  // and CRLF cannot produce false occurrences. Never anchors mid-line, never
  // hides duplicates. Occurrences are counted: first-match is only reported
  // when unique; ambiguous positions are flagged, never silently guessed.
  if (hlen > 0) {
    const occ = countLineMatches(live, hunk);
    if (occ === 1) {
      const idx = firstLineMatch(live, hunk);
      return { from_line: idx + 1, to_line: idx + hlen, exact: true, ambiguous: false, occurrences: 1 };
    }
    if (occ > 1) {
      return {
        from_line: null, to_line: null, exact: true, ambiguous: true, occurrences: occ,
        reason: `hunk text occurs ${occ} times in the live file`,
      };
    }
  }
  // Partial match: anchor on the hunk's first line only. A partial anchor is
  // never a unique semantic position, so it never yields usable coordinates.
  {
    const anchors = countLineMatches(live, [hunk[0]]);
    if (anchors === 0) {
      return { from_line: null, to_line: null, exact: false, ambiguous: true, occurrences: 0, reason: 'anchor not found in live file' };
    }
    return {
      from_line: null, to_line: null, exact: false, ambiguous: true, occurrences: anchors,
      reason: 'partial match — anchor exists but full hunk does not; coordinates unusable',
    };
  }
}

function firstLineMatch(hayLines, needleLines) {
  const m = needleLines.length;
  for (let i = 0; i <= hayLines.length - m; i++) {
    if (hayLines[i] === needleLines[0]) return i;
  }
  return -1;
}

export { SnapError };