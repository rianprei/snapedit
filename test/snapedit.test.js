'use strict';

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/store.js';
import { merge3 } from '../src/merge3.js';
import { diff } from '../src/diff.js';
import { readSnapshot, applySnapshotPatch, locateHunk, SnapError } from '../src/snapshot.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'snapedit-test-'));

function freshStore() {
  return new Store(path.join(tmp, Math.random().toString(36).slice(2)));
}

function writeFile(name, content) {
  const p = path.join(tmp, name);
  fs.writeFileSync(p, content);
  return p;
}

const BASE = ['a\n', 'b\n', 'c\n', 'd\n', 'e\n'];

test('diff: replay reproduces ours', () => {
  const cases = [
    [['a', 'b', 'c', 'd'], ['a', 'X', 'c', 'd']],
    [['a', 'b'], ['a', 'b', 'c']],
    [['a', 'b', 'c'], ['a']],
    [[], ['x', 'y']],
    [['a', 'b', 'c'], ['a', 'b', 'c']],
    [['a', 'b', 'c'], ['b', 'c', 'd']],
    [['a', 'b'], ['a']],
    [['4', '3', '3', '3', '2', '0'], ['0', '1', '1', '4', '3']],
    [['1', '0', '4', '4', '4', '2', '1'], ['4', '0', '3', '4']],
    [['1', '3', '0', '1', '2', '3', '1', '2'], ['0', '2']],
    [['3', '4', '4', '1', '4'], ['2', '4', '0', '4', '1', '0']],
  ];
  for (const [base, ours] of cases) {
    const result = [];
    for (const op of diff(base, ours)) {
      if (op.t === 'chg' && op.ours[0] < op.ours[1]) result.push(...ours.slice(op.ours[0], op.ours[1]));
      else if (op.t === 'eq') result.push(...base.slice(op.base[0], op.base[1]));
    }
    assert.deepEqual(result, ours, JSON.stringify({ base, ours }));
  }
});

test('diff: replay reproduces ours (fuzz 500)', () => {
  let seed = 42;
  const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
  for (let t = 0; t < 500; t++) {
    const nb = 1 + Math.floor(rnd() * 9), no = 1 + Math.floor(rnd() * 9);
    const base = Array.from({ length: nb }, () => String(Math.floor(rnd() * 5)));
    const ours = Array.from({ length: no }, () => String(Math.floor(rnd() * 5)));
    const ops = diff(base, ours);
    const res = [];
    for (const op of ops) {
      if (op.t === 'eq') res.push(...base.slice(op.base[0], op.base[1]));
      else if (op.ours[1] > op.ours[0]) res.push(...ours.slice(op.ours[0], op.ours[1]));
    }
    assert.deepEqual(res, ours, `t=${t} ${JSON.stringify({ base, ours, ops })}`);
  }
});

test('diff: eq runs report identical content on both sides', () => {
  const base = ['a', 'b', 'c', 'd'], ours = ['x', 'a', 'b', 'y', 'c', 'd'];
  for (const op of diff(base, ours)) {
    if (op.t === 'eq') {
      assert.deepEqual(base.slice(op.base[0], op.base[1]), ours.slice(op.ours[0], op.ours[1]));
    }
  }
});

test('merge3: no live changes', () => {
  const r = merge3(['a', 'b', 'c', 'd', 'e'], ['a', 'b', 'c', 'd', 'e'], 1, 2, ['B2']);
  assert.equal(r.ok, true);
  assert.deepEqual(r.lines, ['a', 'B2', 'c', 'd', 'e']);
});

test('merge3: insertion above hunk shifts, merge preserves', () => {
  const r = merge3(['a', 'b', 'c', 'd', 'e'], ['X', 'a', 'b', 'c', 'd', 'e'], 1, 2, ['B2']);
  assert.equal(r.ok, true);
  assert.deepEqual(r.lines, ['X', 'a', 'B2', 'c', 'd', 'e']);
});

test('merge3: deletion elsewhere preserved', () => {
  const r = merge3(['a', 'b', 'c', 'd', 'e'], ['a', 'b', 'c', 'd'], 1, 2, ['B2']);
  assert.equal(r.ok, true);
  assert.deepEqual(r.lines, ['a', 'B2', 'c', 'd']);
});

test('merge3: replacement inside hunk region conflicts (content differs)', () => {
  const r = merge3(['a', 'b', 'c', 'd', 'e'], ['a', 'b-OTHER', 'c', 'd', 'e'], 1, 3, ['B2']);
  assert.equal(r.ok, false);
  assert.ok(r.conflicts.length >= 1);
  assert.equal(r.conflicts[0].kind, 'overlap_content_differs');
});

test('merge3: same edit already applied by live — no conflict', () => {
  const r = merge3(['a', 'b', 'c', 'd', 'e'], ['a', 'REFORMAT', 'c', 'd', 'e'], 1, 2, ['REFORMAT']);
  assert.equal(r.ok, true);
  assert.deepEqual(r.lines, ['a', 'REFORMAT', 'c', 'd', 'e']);
});

test('merge3: regression — pure insert at EOF must be anchored at EOF, not position 0', () => {
  const base = ['L37', 'L4', 'L28', 'L24', 'L35'];
  const ours = ['L33', 'L37', 'L4', 'L28', 'L24', 'L35', 'L8'];
  const r = merge3(base, ours, 4, 5, ['L21']);
  assert.equal(r.ok, true);
  assert.deepEqual(r.lines, ['L33', 'L37', 'L4', 'L28', 'L24', 'L21', 'L8']);
});

test('merge3: live insertion strictly inside hunk is a conflict, never silent reorder', () => {
  const r = merge3(['L2', 'L39', 'L36', 'L3'], ['L16', 'L2', 'L39', 'L36', 'L4', 'L3'], 2, 4, ['L5']);
  assert.equal(r.ok, false);
  assert.ok(r.conflicts.some(c => c.kind === 'insert_anchored_inside_hunk'));
});

test('merge3: oracle fuzz (distinct lines) — 3000 cases, no silent corruption', () => {
  function oracle(base, ours, from, to, patch) {
    const n = base.length, m = ours.length;
    const dp = Array.from({ length: n + 1 }, () => Array(m + 1).fill(0));
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--)
      dp[i][j] = base[i] === ours[j] ? 1 + dp[i + 1][j + 1] : Math.max(dp[i + 1][j], dp[i][j + 1]);
    const out = [];
    let i = 0, j = 0, pe = false;
    while (i < n && j < m) {
      if (base[i] === ours[j]) {
        if (i >= from && i < to) { if (!pe) { out.push(...patch); pe = true; } }
        else out.push(base[i]);
        i++; j++;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) { i++; }
      else { out.push(ours[j]); j++; }
    }
    while (j < m) { out.push(ours[j]); j++; }
    return out;
  }
  let seed = 4242;
  const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
  let okCount = 0;
  for (let t = 0; t < 3000; t++) {
    const names = Array.from({ length: 40 }, (_, k) => 'L' + k);
    for (let i = names.length - 1; i > 0; i--) { const k = Math.floor(rnd() * (i + 1)); [names[i], names[k]] = [names[k], names[i]]; }
    const nlen = 2 + Math.floor(rnd() * 8);
    const base = names.slice(0, nlen);
    let ours = base.slice();
    const used = new Set(base);
    const fresh = () => { let v; do { v = names[Math.floor(rnd() * names.length)]; } while (used.has(v)); used.add(v); return v; };
    const edits = 1 + Math.floor(rnd() * 3);
    for (let e = 0; e < edits; e++) {
      const op = rnd();
      if (op < 0.4 && ours.length > 0) { ours.splice(Math.floor(rnd() * ours.length), 1); }
      else if (op < 0.7) { const v = fresh(); ours.splice(Math.floor(rnd() * (ours.length + 1)), 0, v); }
      else { const v = fresh(); ours[Math.floor(rnd() * ours.length)] = v; }
    }
    const from = 1 + Math.floor(rnd() * Math.max(1, base.length));
    const to = Math.min(base.length, from + Math.floor(rnd() * (base.length - from + 1)));
    const patch = [fresh()];
    const r = merge3(base, ours, from - 1, to, patch);
    if (!r.ok) continue;
    okCount++;
    const exp = oracle(base, ours, from - 1, to, patch);
    assert.deepEqual(r.lines, exp, `case base=${JSON.stringify(base)} ours=${JSON.stringify(ours)} hunk=[${from},${to}] patch=${JSON.stringify(patch)}`);
  }
  assert.ok(okCount > 0, 'fuzz should produce some successful merges');
});

test('apply: fast path splice', () => {
  const store = freshStore();
  const file = writeFile('f1.txt', BASE.join(''));
  const snap = readSnapshot(file, {}, store);
  const r = applySnapshotPatch(file, snap.blob_id, 2, 2, 'B2\n', store);
  assert.equal(r.mode, 'fast');
  assert.equal(fs.readFileSync(file, 'utf8'), 'a\nB2\nc\nd\ne\n');
});

test('apply: pure delete via empty content', () => {
  const store = freshStore();
  const file = writeFile('f2.txt', BASE.join(''));
  const snap = readSnapshot(file, {}, store);
  const r = applySnapshotPatch(file, snap.blob_id, 3, 3, '', store);
  assert.equal(r.mode, 'fast');
  assert.equal(r.written_lines, 0);
  assert.equal(fs.readFileSync(file, 'utf8'), 'a\nb\nd\ne\n');
});

test('apply: merged path — prior insertion shifts hunk', () => {
  const store = freshStore();
  const file = writeFile('f3.txt', BASE.join(''));
  const snap = readSnapshot(file, {}, store);
  fs.writeFileSync(file, 'X\n' + BASE.join(''));
  const r = applySnapshotPatch(file, snap.blob_id, 2, 2, 'B2\n', store);
  assert.equal(r.mode, 'merged');
  assert.equal(fs.readFileSync(file, 'utf8'), 'X\na\nB2\nc\nd\ne\n');
});

test('apply: conflict reported, file untouched', () => {
  const store = freshStore();
  const file = writeFile('f4.txt', BASE.join(''));
  const snap = readSnapshot(file, {}, store);
  fs.writeFileSync(file, 'a\nb-OTHER\nc\nd\ne\n');
  const before = fs.readFileSync(file, 'utf8');
  const r = applySnapshotPatch(file, snap.blob_id, 2, 2, 'B2\n', store);
  assert.equal(r.ok, false);
  assert.equal(r.mode, 'conflict');
  assert.ok(r.conflicts.length >= 1);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
});

test('apply: stale range raises SnapError', () => {
  const store = freshStore();
  const file = writeFile('f5.txt', BASE.join(''));
  const snap = readSnapshot(file, {}, store);
  assert.throws(
    () => applySnapshotPatch(file, snap.blob_id, 100, 100, 'z\n', store),
    (e) => e instanceof SnapError && e.kind === 'range_out_of_snapshot'
  );
});

test('apply: unknown blob -> snapshot_missing', () => {
  const store = freshStore();
  const file = writeFile('f6.txt', BASE.join(''));
  assert.throws(
    () => applySnapshotPatch(file, '0'.repeat(64), 1, 1, 'z\n', store),
    (e) => e instanceof SnapError && e.kind === 'snapshot_missing'
  );
});

test('large file: 50k lines — snapshot read paged, apply at depth', () => {
  const store = freshStore();
  const lines = Array.from({ length: 50000 }, (_, i) => `L${i}\n`);
  const file = writeFile('big.txt', lines.join(''));
  const snap = readSnapshot(file, {}, store);
  assert.equal(snap.total_lines, 50000);
  const p4 = readSnapshot(file, { page: 4, page_size: 200 }, store);
  assert.equal(p4.lines.length, 200);
  assert.equal(p4.lines[0].n, 801);
  const r = applySnapshotPatch(file, snap.blob_id, 25000, 25000, 'MID-EDIT\n', store);
  assert.equal(r.mode, 'fast');
  const out = fs.readFileSync(file, 'utf8').split('\n');
  assert.equal(out[24999], 'MID-EDIT');
  assert.equal(fs.readFileSync(file, 'utf8').split('\n').length, 50001);
});

test('locate: exact hunk after live insertion above', () => {
  const store = freshStore();
  const file = writeFile('f7.txt', BASE.join(''));
  const snap = readSnapshot(file, {}, store);
  fs.writeFileSync(file, 'X\n' + BASE.join(''));
  const loc = locateHunk(file, snap.blob_id, 2, 3, store);
  assert.equal(loc.exact, true);
  assert.equal(loc.from_line, 3);
  assert.equal(loc.to_line, 4);
});

test('locate: no match -> null', () => {
  const store = freshStore();
  const file = writeFile('f8.txt', BASE.join(''));
  const snap = readSnapshot(file, {}, store);
  fs.writeFileSync(file, 'nothing similar here\n');
  const loc = locateHunk(file, snap.blob_id, 1, 2, store);
  assert.equal(loc.from_line, null);
  assert.equal(loc.exact, false);
});

test('locate: hunk-range outside snapshot raises SnapError', () => {
  const store = freshStore();
  const file = writeFile('f9.txt', BASE.join(''));
  const snap = readSnapshot(file, {}, store);
  assert.throws(
    () => locateHunk(file, snap.blob_id, 1, 9999, store),
    (e) => e instanceof SnapError && e.kind === 'bad_range'
  );
});
// ---------------- Concurrency (A–E), real subprocesses ----------------

import { spawn } from 'node:child_process';

const BIN = new URL('../bin/snapedit', import.meta.url).pathname;

function runCli(args, opts = {}) {
  return new Promise((resolve) => {
    const p = spawn(BIN, args, { env: { ...process.env, ...opts.env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    p.stdout.on('data', (d) => { stdout += d; });
    p.stderr.on('data', (d) => { stderr += d; });
    p.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

function parseOut(r) {
  return JSON.parse(r.stdout.trim());
}

test('concurrency A: two parallel applies on disjoint ranges — both succeed, no data lost', async () => {
  const store = freshStore();
  const dir = store.dir;
  const file = writeFile('concA.txt', ['a\n', 'b\n', 'c\n', 'd\n', 'e\n', 'f\n'].join(''));
  const snapA = readSnapshot(file, {}, store);
  const snapB = readSnapshot(file, {}, store);
  assert.equal(snapA.blob_id, snapB.blob_id);
  const [r1, r2] = await Promise.all([
    runCli(['apply', file, snapA.blob_id, '2', '2', '--content', 'B2\n'], { env: { SNAPEDIT_DIR: dir } }),
    runCli(['apply', file, snapB.blob_id, '5', '5', '--content', 'E5\n'], { env: { SNAPEDIT_DIR: dir } }),
  ]);
  const p1 = parseOut(r1);
  const p2 = parseOut(r2);
  assert.equal(p1.ok, true, r1.stderr);
  assert.equal(p2.ok, true, r2.stderr);
  const final = fs.readFileSync(file, 'utf8');
  const lines = final.split('\n');
  assert.ok(final.includes('B2'), 'B2 edit present');
  assert.ok(final.includes('E5'), 'E5 edit present');
  assert.equal(final.split('\n').length, 7);
});

test('concurrency B: parallel edits same range — conflict reported, never corrupted write', async () => {
  const store = freshStore();
  const dir = store.dir;
  const file = writeFile('concB.txt', ['a\n', 'b\n', 'c\n', 'd\n', 'e\n'].join(''));
  const snapA = await readSnapshot(file, {}, store);
  const snapB = await readSnapshot(file, {}, store);
  const [r1, r2] = await Promise.all([
    runCli(['apply', file, snapA.blob_id, '3', '3', '--content', 'X3\n'], { env: { SNAPEDIT_DIR: dir } }),
    runCli(['apply', file, snapB.blob_id, '3', '3', '--content', 'Y3\n'], { env: { SNAPEDIT_DIR: dir } }),
  ]);
  const out1 = parseOut(r1);
  const out2 = parseOut(r2);
  const okCount = [out1.ok, out2.ok].filter(Boolean).length;
  assert.equal(okCount, 1, `exactly one succeeds, got ${JSON.stringify({ out1, out2 })}`);
  const final = fs.readFileSync(file, 'utf8');
  assert.equal(final.split('\n').length, 6, 'no line loss');
  // File must contain a single replacement for line 3 (either X or Y), never nothing/corruption.
  const hasX = final.includes('X3\n');
  const hasY = final.includes('Y3\n');
  assert.equal(hasX && hasY, false, 'cannot have both conflicting edits');
  assert.equal(hasX || hasY, true, 'one conflicting edit must be applied or reported, file intact');
});

test('concurrency C: read during apply — snapshot blob never torn', async () => {
  const store = freshStore();
  const dir = store.dir;
  const file = writeFile('concC.txt', Array.from({ length: 20 }, (_, i) => 'l' + i + '\n').join(''));
  const snap = await readSnapshot(file, {}, store);
  const reads = [];
  for (let i = 0; i < 5; i++) {
    reads.push(runCli(['read', file], { env: { SNAPEDIT_DIR: dir } }));
  }
  const applyP = runCli(['apply', file, snap.blob_id, '10', '12', '--content', 'NEW\n'], { env: { SNAPEDIT_DIR: dir } });
  const [readR, applyR] = await Promise.all([Promise.all(reads), applyP]);
  for (const r of readR) {
    const out = parseOut(r);
    assert.ok(typeof out.blob_id === 'string' && out.blob_id.length === 64, 'read returns blob_id');
    assert.ok(out.lines.length > 0 && out.lines.every((l) => typeof l.n === 'number' && typeof l.text === 'string'));
  }
  const applyOut = parseOut(applyR);
  if (applyOut.ok) assert.ok(true); else assert.equal(applyOut.kind, 'concurrent_change'); // allowed
});

test('concurrency D: stale apply after concurrent edit raises conflict, file untouched', async () => {
  const store = freshStore();
  const dir = store.dir;
  const file = writeFile('concD.txt', ['a\n', 'b\n', 'c\n'].join(''));
  const snap1 = readSnapshot(file, {}, store);
  const apply1 = await runCli(['apply', file, snap1.blob_id, '2', '2', '--content', 'B2\n'], { env: { SNAPEDIT_DIR: dir } });
  assert.equal(parseOut(apply1).ok, true);
  const before = fs.readFileSync(file, 'utf8');
  const apply2 = await runCli(['apply', file, snap1.blob_id, '2', '2', '--content', 'B2B\n'], { env: { SNAPEDIT_DIR: dir } });
  const out2 = parseOut(apply2);
  assert.equal(out2.ok, false);
  assert.equal(out2.mode, 'conflict', 'stale edit against same range must conflict');
  assert.equal(fs.readFileSync(file, 'utf8'), before, 'file untouched after stale apply');
});

test('concurrency E: 3 parallel applies from same snapshot serialize — all edits land, no loss, no corruption', async () => {
  const store = freshStore();
  const dir = store.dir;
  const file = writeFile('concE.txt', ['a\n', 'b\n', 'c\n', 'd\n', 'e\n'].join(''));
  const snap = readSnapshot(file, {}, store);
  const results = await Promise.all([
    runCli(['apply', file, snap.blob_id, '2', '2', '--content', 'W\n'], { env: { SNAPEDIT_DIR: dir } }),
    runCli(['apply', file, snap.blob_id, '3', '3', '--content', 'M\n'], { env: { SNAPEDIT_DIR: dir } }),
    runCli(['apply', file, snap.blob_id, '4', '4', '--content', 'M\n'], { env: { SNAPEDIT_DIR: dir } }),
  ]);
  const outs = results.map(parseOut);
  for (const o of outs) {
    assert.equal(o.ok, true, `apply must succeed under lock, got ${JSON.stringify(o)}`);
  }
  const final = fs.readFileSync(file, 'utf8');
  const lines = final.split('\n');
  assert.equal(lines.length, 6, 'no line loss');
  assert.deepEqual(lines.slice(0, 5), ['a', 'W', 'M', 'M', 'e'], 'all three edits applied in order');
});

test('EOL: file without trailing newline stays without trailing newline', () => {
  const store = freshStore();
  const file = writeFile('eol1.txt', 'x\ny\nz');
  const s = readSnapshot(file, {}, store);
  const r = applySnapshotPatch(file, s.blob_id, 3, 3, 'Z', store);
  assert.equal(r.ok, true);
  assert.equal(fs.readFileSync(file, 'utf8'), 'x\ny\nZ');
});

test('EOL: CRLF file without trailing newline preserves shape', () => {
  const store = freshStore();
  const file = writeFile('eol2.txt', 'x\r\ny\r\nz');
  const s = readSnapshot(file, {}, store);
  const r = applySnapshotPatch(file, s.blob_id, 2, 2, 'Y', store);
  assert.equal(r.ok, true);
  assert.equal(fs.readFileSync(file, 'utf8'), 'x\r\nY\r\nz');
});

test('EOL: empty file then append works via fresh snapshot', () => {
  const store = freshStore();
  const file = writeFile('eol3.txt', '');
  const s = readSnapshot(file, {}, store);
  assert.equal(s.total_lines, 0);
  const r = applySnapshotPatch(file, s.blob_id, 1, 1, 'x\n', store);
  assert.equal(r.ok, true);
  assert.equal(fs.readFileSync(file, 'utf8'), 'x\n');
});

test('write safety: lock file blocks concurrent apply, file untouched', () => {
  const store = freshStore();
  const file = writeFile('lock1.txt', 'a\nb\nc\n');
  const s = readSnapshot(file, {}, store);
  fs.writeFileSync(file + '.snapedit-lock', 'held by other');
  assert.throws(
    () => applySnapshotPatch(file, s.blob_id, 2, 2, 'B\n', store),
    (e) => e instanceof SnapError && e.kind === 'lock_timeout'
  );
  fs.unlinkSync(file + '.snapedit-lock');
  assert.equal(fs.readFileSync(file, 'utf8'), 'a\nb\nc\n');
  const r = applySnapshotPatch(file, s.blob_id, 2, 2, 'B\n', store);
  assert.equal(r.ok, true);
  assert.equal(fs.readFileSync(file, 'utf8'), 'a\nB\nc\n');
  assert.ok(!fs.existsSync(file + '.snapedit-lock'), 'lock released');
});

test('write safety: missing target file -> explicit error, no partial writes', () => {
  const store = freshStore();
  const file = writeFile('gone1.txt', 'a\nb\nc\n');
  const s = readSnapshot(file, {}, store);
  fs.unlinkSync(file);
  assert.throws(
    () => applySnapshotPatch(file, s.blob_id, 2, 2, 'B\n', store),
    (e) => e instanceof SnapError && e.kind === 'file_unreadable'
  );
  assert.ok(!fs.existsSync(file + '.snapedit-lock'), 'no lock leftover');
  assert.deepEqual(fs.readdirSync(tmp).filter(f => f.includes('snapedit-tmp')), []);
});

test('write safety: no tmp leftovers and symlink preserved after apply', () => {
  const store = freshStore();
  const realDir = path.join(tmp, 'real-' + Math.random().toString(36).slice(2));
  fs.mkdirSync(realDir);
  const target = path.join(realDir, 't.txt');
  fs.writeFileSync(target, 'a\nb\nc\n');
  const link = path.join(tmp, 'link-' + Math.random().toString(36).slice(2) + '.txt');
  fs.symlinkSync(target, link);
  const s = readSnapshot(link, {}, store);
  const r = applySnapshotPatch(link, s.blob_id, 2, 2, 'B\n', store);
  assert.equal(r.ok, true);
  assert.equal(fs.readFileSync(target, 'utf8'), 'a\nB\nc\n');
  assert.ok(fs.lstatSync(link).isSymbolicLink());
  assert.deepEqual(fs.readdirSync(realDir).filter(f => f.includes('snapedit-tmp')), []);
});

test('write safety: stale lock from dead process is recovered automatically', () => {
  const store = freshStore();
  const file = writeFile('stale.txt', 'a\nb\nc\n');
  const s = readSnapshot(file, {}, store);
  fs.writeFileSync(file + '.snapedit-lock', JSON.stringify({ pid: 99999999, at: Date.now() - 60000 }));
  const r = applySnapshotPatch(file, s.blob_id, 2, 2, 'B\n', store);
  assert.equal(r.ok, true);
  assert.equal(fs.readFileSync(file, 'utf8'), 'a\nB\nc\n');
  assert.ok(!fs.existsSync(file + '.snapedit-lock'), 'stale lock removed');
});

test('MCP: apply without new_content must be an explicit error, never a silent delete', () => {
  const store = freshStore();
  const file = writeFile('nocontent.txt', 'a\nb\nc\n');
  const s = readSnapshot(file, {}, store);
  assert.throws(
    () => applySnapshotPatch(file, s.blob_id, 2, 2, undefined, store),
    (e) => e instanceof SnapError && e.kind === 'bad_content'
  );
  assert.equal(fs.readFileSync(file, 'utf8'), 'a\nb\nc\n');
});

test('EOL: dominant line ending choice (documented behavior)', () => {
  const store = freshStore();
  const file = writeFile('mixed.txt', 'x\r\ny\nz\r\n');
  const s = readSnapshot(file, {}, store);
  const r = applySnapshotPatch(file, s.blob_id, 2, 2, 'Y\n', store);
  assert.equal(r.ok, true);
  const raw = fs.readFileSync(file, 'utf8');
  // dominant EOL of the original file is CRLF (2 vs 1); the dominant style governs
  assert.equal(raw, 'x\r\nY\r\nz\r\n');
});

test('merge3: disproportional op overlapping the hunk must conflict, never silently skip the patch', () => {
  // live rewrote base[6..9) as one line (chg 3->1); patch deletes base[7..9).
  // The overlapping op cannot be projected 1:1, so the merge must be an
    // explicit conflict; a clean success here would mean the delete is lost.
  const base = ['cc','bb','cc','dd','aa','cc','cc','cc','cc'];
  const ours = ['x10','x19','bb','cc','dd','x18','cc','x88'];
  const r = merge3(base, ours, 7, 9, []);
  assert.equal(r.ok, false);
  assert.equal(r.conflicts.length, 1);
  assert.equal(r.conflicts[0].kind, 'overlap_content_differs');
});

test('locate: duplicated lines — reports ambiguity with occurrence count, never silently guesses', async () => {
  const store = freshStore();
  const file = writeFile('amb.txt', ['a\n', 'b\n', 'c\n', 'a\n', 'a\n', 'b\n', 'c\n'].join(''));
  const snap = readSnapshot(file, {}, store);
  fs.writeFileSync(file, ['X1\n', 'a\n', 'b\n', 'c\n', 'X2\n', 'a\n', 'b\n', 'c\n'].join(''));
  const loc = locateHunk(file, snap.blob_id, 1, 3, store);
  assert.equal(loc.exact, true);
  assert.equal(loc.ambiguous, true, 'same 3-line hunk appears twice in live file');
  assert.equal(loc.occurrences, 2);
  assert.equal(loc.from_line, null, 'ambiguous hunk must NOT expose usable coordinates');
  assert.equal(loc.to_line, null, 'ambiguous hunk must NOT expose usable coordinates');
  fs.writeFileSync(file, ['Z1\n', 'a\n', 'a\n', 'b\n', 'c\n'].join(''));
  const locOne = locateHunk(file, snap.blob_id, 4, 5, store);
  assert.equal(locOne.exact, true, 'unique a,a pair must match exactly');
  assert.equal(locOne.from_line, 2);
  assert.equal(locOne.ambiguous, false, 'unique hunk must not be flagged');
  assert.equal(locOne.occurrences, 1);
});

test('locate: 100-line hunk on 100k-line file does NOT blow up — O(1) scan per window (perf regression)', () => {
  const store = freshStore();
  const lines = Array.from({ length: 100000 }, (_, i) => `line${i}\n`);
  const file = writeFile('perf_locate.txt', lines.join(''));
  const snap = readSnapshot(file, {}, store);
  fs.writeFileSync(file, 'ZERO\n' + lines.join(''));
  const t0 = Date.now();
  const loc = locateHunk(file, snap.blob_id, 40000, 40100, store);
  const ms = Date.now() - t0;
  assert.equal(loc.exact, true);
  assert.equal(loc.from_line, 40001);
  assert.ok(ms < 1000, `locate took ${ms}ms (must stay well under 1s)`);
});

test('store: path-like blob_id is rejected, never touches filesystem outside blobs dir', () => {
  const store = freshStore();
  assert.throws(
    () => store.get('../../etc/passwd'),
    (e) => e instanceof SnapError && e.kind === 'bad_blob'
  );
  assert.throws(
    () => store.get('zzz'.repeat(64)),
    (e) => e instanceof SnapError && e.kind === 'bad_blob'
  );
});

test('store: put of identical content is idempotent across processes (EEXIST race regression)', () => {
  const storeA = freshStore();
  const id = storeA.put(Buffer.from('same bytes'), {});
  const storeB = new Store(storeA.dir);
  const id2 = storeB.put(Buffer.from('same bytes'), {});
  assert.equal(id, id2, 'content-addressed same id');
  assert.equal(storeB.has(id), true);
});

test('apply: uncreatable lock dir raises structured lock_unwritable, not raw EACCES', () => {
  // Skip when running as root since root can write to any directory
  if (process.getuid && process.getuid() === 0) {
    return; // skip test as root
  }
  const store = freshStore();
  const f = writeFile('re_lock.txt', 'a\nb\nc\n');
  const s = readSnapshot(f, {}, store);
  const dir = path.dirname(f);
  fs.chmodSync(dir, 0o555);
  try {
    assert.throws(
      () => applySnapshotPatch(f, s.blob_id, 2, 2, 'B\n', store),
      (e) => e instanceof SnapError && e.kind === 'lock_unwritable'
    );
  } finally {
    fs.chmodSync(dir, 0o755);
  }
  assert.equal(fs.readFileSync(f, 'utf8'), 'a\nb\nc\n');
});

// ---------------- Ambiguity safety (adversarial) ----------------
// Invariant: match_count != 1 => ZERO WRITE.
// apply_snapshot_patch must refuse hunks whose text occurs >1 time in the
// live file (mode:'ambiguous'), leave the file byte-for-byte identical, and
// never create a tmp or write. Unique hunks must keep working.

import { createHash } from 'node:crypto';
import { sha256 } from '../src/store.js';

function shaFile(p) {
  return createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}

test('safety: hunk text twice in live file -> apply refused, file byte-for-byte identical', async () => {
  const store = freshStore();
  const f = writeFile('amb_apply1.txt', ['A1\n', 'target\n', 'END1\n', 'A2\n', 'target\n', 'END2\n'].join(''));
  const s = readSnapshot(f, {}, store);
  const beforeHash = shaFile(f);
  const r = applySnapshotPatch(f, s.blob_id, 2, 2, 'CHANGED\n', store);
  assert.equal(r.ok, false);
  assert.equal(r.mode, 'ambiguous', `got ${JSON.stringify(r)}`);
  assert.equal(r.occurrences, 2);
  assert.equal(shaFile(f), beforeHash, 'file must be byte-for-byte identical');
  assert.ok(!fs.existsSync(f + '.snapedit-lock'), 'no lock leftover');
});

test('safety: ten identical occurrences refuse apply, file intact', async () => {
  const store = freshStore();
  const lines = [];
  for (let i = 0; i < 10; i++) { lines.push('marker\n', 'filler-' + i + '\n'); }
  const f = writeFile('ambig10.txt', lines.join(''));
  const s = readSnapshot(f, {}, store);
  const before = fs.readFileSync(f, 'utf8');
  const r = applySnapshotPatch(f, s.blob_id, 1, 1, 'OTHER\n', store);
  assert.equal(r.ok, false);
  assert.equal(r.mode, 'ambiguous');
  assert.equal(r.occurrences, 10);
  assert.equal(fs.readFileSync(f, 'utf8'), before);
});

test('safety: occurrences separated by thousands of lines still refused', async () => {
  const store = freshStore();
  const linesB = ['seed\n'];
  for (let i = 0; i < 1500; i++) linesB.push('pad2-' + i + '\n');
  linesB.push('seed\n');
  const f = writeFile('ambig_far.txt', linesB.join(''));
  const s = readSnapshot(f, {}, store);
  const before = fs.readFileSync(f, 'utf8');
  const r = applySnapshotPatch(f, s.blob_id, 1, 1, 'replaced\n', store);
  assert.equal(r.ok, false);
  assert.equal(r.mode, 'ambiguous');
  assert.equal(r.occurrences, 2);
  assert.equal(fs.readFileSync(f, 'utf8'), before);
});

test('safety: nearly identical content — unique hunk applies, duplicated one refuses', async () => {
  const store = freshStore();
  const f = writeFile('near.txt', 'a\nb\nc\na\nb\nd\n');
  const s = readSnapshot(f, {}, store);
  // 'a b' (snapshot lines 1-2) occurs twice (lines 1-2 and 4-5) -> ambiguous.
  const rAmb = applySnapshotPatch(f, s.blob_id, 1, 2, 'AA\nBB\n', store);
  assert.equal(rAmb.ok, false);
  assert.equal(rAmb.mode, 'ambiguous', 'a b occurs twice (lines 1-2 and 4-5)');
  assert.equal(fs.readFileSync(f, 'utf8'), 'a\nb\nc\na\nb\nd\n', 'untouched');
  // 'b d' (snapshot lines 5-6) occurs only once -> unique, applies.
  const rUniq = applySnapshotPatch(f, s.blob_id, 5, 6, 'BB\nDD\n', store);
  assert.equal(rUniq.ok, true, JSON.stringify(rUniq));
  assert.equal(fs.readFileSync(f, 'utf8'), 'a\nb\nc\na\nBB\nDD\n');
});

test('safety: repeated content at start and end refuses', async () => {
  const store = freshStore();
  const f = writeFile('dup_ends.txt', 'mark\nx\nmark\n');
  const s = readSnapshot(f, {}, store);
  const before = fs.readFileSync(f, 'utf8');
  const r = applySnapshotPatch(f, s.blob_id, 1, 1, 'M2\n', store);
  assert.equal(r.ok, false);
  assert.equal(r.mode, 'ambiguous');
  assert.equal(fs.readFileSync(f, 'utf8'), before);
});

test('safety: duplicated hunk after live shift — ambiguity detected post-merge candidate, refused', async () => {
  const store = freshStore();
  const f = writeFile('amb_shift.txt', 'one\ntwo\nthree\n');
  const s = readSnapshot(f, {}, store);
  fs.writeFileSync(f, 'ZERO\none\ntwo\nthree\none\ntwo\nthree\n');
  const before = fs.readFileSync(f, 'utf8');
  const r = applySnapshotPatch(f, s.blob_id, 1, 2, '1\n2\n', store);
  assert.equal(r.ok, false);
  assert.equal(r.mode, 'ambiguous', 'one-two occurs twice after shift: ' + JSON.stringify(r));
  assert.equal(r.occurrences, 2);
  assert.equal(fs.readFileSync(f, 'utf8'), before);
});

test('safety: unique hunk still applies (no false positive)', async () => {
  const store = freshStore();
  const f = writeFile('uniq_ok.txt', 'a\nb\nc\n');
  const s = readSnapshot(f, {}, store);
  const r = applySnapshotPatch(f, s.blob_id, 2, 2, 'B2\n', store);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(fs.readFileSync(f, 'utf8'), 'a\nB2\nc\n');
});

test('safety: match_count!=1 => zero write fuzz (0/1/2/N occurrences)', async () => {
  const store = freshStore();
  let seed = 777;
  const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
  for (let t = 0; t < 40; t++) {
    const dupCount = [0, 1, 2, 3, 5, 10][Math.floor(rnd() * 6)];
    const f = writeFile('safety_fuzz_' + t + '.txt', '');
    const parts = [];
    parts.push('target\n');                                  // line 1
    for (let i = 0; i < dupCount; i++) {
      for (let k = 0; k < 1 + Math.floor(rnd() * 4); k++) parts.push('midsep-' + i + '-' + k + '\n');
      parts.push('target\n');
    }
    for (let i = 0; i < 3; i++) parts.push('tail-' + i + '\n');
    fs.writeFileSync(f, parts.join(''));
    const s = readSnapshot(f, {}, store);
    const before = fs.readFileSync(f, 'utf8');
    const r = applySnapshotPatch(f, s.blob_id, 1, 1, 'TARGET2\n', store);
    if (dupCount === 0) {
      assert.equal(r.ok, true, `case ${t} unique must apply: ${JSON.stringify(r)}`);
    } else {
      assert.equal(r.ok, false, `case ${t} dup=${dupCount} must refuse: ${JSON.stringify(r)}`);
      assert.equal(r.mode, 'ambiguous', `case ${t}: ${JSON.stringify(r)}`);
      assert.equal(r.occurrences, dupCount + 1, `case ${t}`);
      assert.equal(fs.readFileSync(f, 'utf8'), before, `case ${t}: file must be byte-for-byte`);
    }
  }
});

test('safety: sha256 before == sha256 after on ambiguous refusal (byte identity proof)', async () => {
  const store = freshStore();
  const f = writeFile('sha_proof.txt', 'p\nq\nr\ns\np\nq\nr\ns\n');
  const s = readSnapshot(f, {}, store);
  const before = shaFile(f);
  const r = applySnapshotPatch(f, s.blob_id, 1, 2, 'P\nQ\n', store);
  assert.equal(r.ok, false);
  assert.equal(r.mode, 'ambiguous');
  assert.equal(shaFile(f), before);
  assert.equal(sha256(fs.readFileSync(f, 'utf8')), before, 'snapshot-relative sha agrees');
});

test('safety: line-prefix false positive — targetX must not count as target', async () => {
  const store = freshStore();
  const f = writeFile('prefix.txt', 'target\ntargetX\n');
  const s = readSnapshot(f, {}, store);
  const r = applySnapshotPatch(f, s.blob_id, 1, 1, 'T1\n', store);
  assert.equal(r.ok, true, 'target occurs once as a whole line, targetX is a different line: ' + JSON.stringify(r));
  assert.equal(fs.readFileSync(f, 'utf8'), 'T1\ntargetX\n');
});

test('safety: empty line and unicode lines are exact — no substring or join artifacts', async () => {
  const store = freshStore();
  const f = writeFile('edge_lines.txt', 'x\n\némoji 😀\ny\n\nz\n');
  const s = readSnapshot(f, {}, store);
  // hunk [2,2] = empty line: occurs twice (2 and 5) -> ambiguous
  const rAmb = applySnapshotPatch(f, s.blob_id, 2, 2, 'FILL\n', store);
  assert.equal(rAmb.ok, false);
  assert.equal(rAmb.mode, 'ambiguous', JSON.stringify(rAmb));
  assert.equal(fs.readFileSync(f, 'utf8'), 'x\n\némoji 😀\ny\n\nz\n');
  // hunk [3,3] = émoji line: unique -> applies
  const rUniq = applySnapshotPatch(f, s.blob_id, 3, 3, 'E2 😀\n', store);
  assert.equal(rUniq.ok, true, JSON.stringify(rUniq));
  assert.equal(fs.readFileSync(f, 'utf8'), 'x\n\nE2 😀\ny\n\nz\n');
  // hunk [2,3] = empty + émoji: unique -> applies
  const s2 = readSnapshot(f, {}, store);
  const rUniq2 = applySnapshotPatch(f, s2.blob_id, 2, 3, 'A\nB\n', store);
  assert.equal(rUniq2.ok, true, JSON.stringify(rUniq2));
  assert.equal(fs.readFileSync(f, 'utf8'), 'x\nA\nB\ny\n\nz\n');
});

test('store prune: old unreferenced blob removed; referenced kept; fresh unreferenced kept', () => {
  const store = freshStore();
  const old = 40 * 24 * 3600 * 1000;

  const unreferenced = 'OLD GARBAGE\n'.repeat(1000);
  const idOld = store.put(unreferenced);
  const oldPath = store.blobPath(idOld);
  const ancient = Date.now() - old;
  fs.utimesSync(oldPath, new Date(ancient / 1000), new Date(ancient / 1000));

  const referencedContent = 'LIVE REFERENCED\n';
  const idRef = store.put(referencedContent, { pathKey: '/x/test-file' });

  const fresh = 'FRESH UNREFERENCED\n';
  const idFresh = store.put(fresh);

  const r = store.prune({ maxAgeMs: old });
  assert.equal(r.removed.length, 1, JSON.stringify(r));
  assert.equal(r.removed[0].blob_id, idOld);
  assert.ok(r.bytes_freed > 0);
  assert.ok(!fs.existsSync(store.blobPath(idOld)), 'old unreferenced blob must be gone');
  assert.ok(fs.existsSync(store.blobPath(idRef)), 'referenced blob must survive');
  assert.ok(fs.existsSync(store.blobPath(idFresh)), 'fresh blob must survive');
});

test('store prune: dry-run reports without deleting; pruned id -> structured snapshot_missing', () => {
  const store = freshStore();
  const content = 'GARBAGE DRYRUN\n'.repeat(100);
  const id = store.put(content);
  const ancient = Date.now() - 40 * 24 * 3600 * 1000;
  fs.utimesSync(store.blobPath(id), new Date(ancient / 1000), new Date(ancient / 1000));

  const dry = store.prune({ maxAgeMs: 30 * 24 * 3600 * 1000, dryRun: true });
  assert.equal(dry.removed.length, 1, JSON.stringify(dry));
  assert.equal(dry.dry_run, true);
  assert.ok(fs.existsSync(store.blobPath(id)), 'dry-run must not delete');

  const wet = store.prune({ maxAgeMs: 30 * 24 * 3600 * 1000 });
  assert.equal(wet.removed.length, 1, JSON.stringify(wet));
  assert.ok(!fs.existsSync(store.blobPath(id)));
  assert.throws(
    () => store.get(id),
    (e) => e.kind === 'snapshot_missing' && /evicted|not in the store/.test(e.message),
    'pruned blob must surface structured snapshot_missing, never raw ENOENT'
  );
});

test('store prune CLI: `store prune --dry-run` reports; `store prune` actually frees bytes', async () => {
  const store = freshStore();
  const f = writeFile('prune_cli.txt', 'a\nb\nc\nd\n');
  const snap = readSnapshot(f, {}, store);
  const content = 'GARBAGE-CLI\n'.repeat(500);
  store.put(content);
  const id = store.put(content);
  const ancient = Date.now() - 40 * 24 * 3600 * 1000;
  fs.utimesSync(store.blobPath(id), new Date(ancient / 1000), new Date(ancient / 1000));

  const dryRun = await runCli(['store', 'prune', '--days', '30', '--dry-run'], { env: { SNAPEDIT_DIR: store.dir } });
  assert.equal(dryRun.code, 0, dryRun.stderr);
  const dry = parseOut(dryRun);
  assert.equal(dry.removed.length, 1, JSON.stringify(dry));
  assert.ok(fs.existsSync(store.blobPath(id)));

  const wet = await runCli(['store', 'prune', '--days', '30'], { env: { SNAPEDIT_DIR: store.dir } });
  assert.equal(wet.code, 0, wet.stderr);
  const r = parseOut(wet);
  assert.equal(r.removed.length, 1, JSON.stringify(r));
  assert.ok(!fs.existsSync(store.blobPath(id)));
  assert.ok(fs.existsSync(store.blobPath(snap.blob_id)), 'snapshot of live file must NEVER be pruned');
});
