'use strict';

// Content-addressed snapshot store.
// An immutable snapshot is: blob_id = sha256(byte content). The store keeps
// blobs under SNAPEDIT_DIR/blobs/ and a small per-path recency index so the
// agent can carry only the id around (no content re-transport).

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';

export const DEFAULT_DIR = process.env.SNAPEDIT_DIR || path.join(os.homedir(), '.snapedit');
const MAX_INDEXED_PER_PATH = 8;

export function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export function splitLines(content) {
  if (content === '') return { lines: [], eol: '', trailing_newline: false };
  const hasNl = content.includes('\n');
  const eol = !hasNl ? '' : (content.includes('\r\n') ? '\r\n' : '\n');
  const trailing_newline = hasNl && (content.endsWith('\n'));
  const body = content.endsWith('\r\n') ? content.slice(0, -2)
    : content.endsWith('\n') ? content.slice(0, -1)
    : content;
  return { lines: body.split('\n').map(l => l.endsWith('\r') ? l.slice(0, -1) : l), eol, trailing_newline };
}

export function joinLines(lines, eol, trailing_newline = true) {
  if (lines.length === 0) return '';
  const body = lines.join(eol);
  return trailing_newline || eol === '' ? body + (eol !== '' ? eol : '') : body;
}

export class SnapError extends Error {
  constructor(kind, message, detail) {
    super(message);
    this.kind = kind;
    this.detail = detail || {};
  }
}

export class Store {
  constructor(dir = DEFAULT_DIR) {
    this.dir = dir;
    this.blobsDir = path.join(dir, 'blobs');
    this.indexFile = path.join(dir, 'index.json');
  }

  _ensure() {
    fs.mkdirSync(this.blobsDir, { recursive: true });
    if (!fs.existsSync(this.indexFile)) {
      fs.writeFileSync(this.indexFile, JSON.stringify({ version: 1, paths: {} }));
    }
    return this.indexFile;
  }

  _index() {
    try {
      return JSON.parse(fs.readFileSync(this.indexFile, 'utf8'));
    } catch {
      return { version: 1, paths: {} };
    }
  }

  blobPath(id) {
    return path.join(this.blobsDir, id + '.snap');
  }

  has(id) {
    return fs.existsSync(this.blobPath(id));
  }

  get(id, { must = true } = {}) {
    if (typeof id !== 'string' || !/^[0-9a-f]{64}$/.test(id)) {
      if (!must) return null;
      throw new SnapError('bad_blob',
        `invalid snapshot id format; refusing path-like ids`, { blob_id: String(id).slice(0, 80) });
    }
    const p = this.blobPath(id);
    if (!fs.existsSync(p)) {
      if (!must) return null;
      throw new SnapError('snapshot_missing',
        `snapshot ${id} is not in the store (possibly very old or evicted)`,
        { blob_id: id });
    }
    const buf = fs.readFileSync(p);
    if (sha256(buf) !== id) {
      throw new SnapError('corrupt_snapshot', `blob ${id} failed content hash veri`, { blob_id: id });
    }
    return buf;
  }

  put(content, { pathKey, via } = {}) {
    const id = sha256(content);
    this._ensure();
    if (!this.has(id)) {
      try {
        fs.writeFileSync(this.blobPath(id), content, { flag: 'wx' });
      } catch (err) {
        if (err.code !== 'EEXIST') throw err;
        // Lost the race: another process just stored the identical immutable
        // blob (same hash → same bytes). The store is fine; do not let the
        // call fail in the middle of an apply that may have already written
        // the target file — a spurious error here would leave the caller
        // believing the apply failed while the file was already changed.
      }
    }
    if (pathKey) this._record(pathKey, { blob_id: id, at: Date.now(), via });
    return id;
  }

  _record(key, entry) {
    this._ensure();
    const idx = this._index();
    const list = (idx.paths[key] = idx.paths[key] || []);
    list.unshift(entry);
    idx.paths[key] = list.slice(0, MAX_INDEXED_PER_PATH);
    fs.writeFileSync(this.indexFile, JSON.stringify(idx));
  }

  recentFor(key) {
    const idx = this._index();
    return (idx.paths[key] || []).map(e => e.blob_id);
  }

  // Explicit GC: removes blob files that are (a) NOT referenced by any entry
  // of the recency index and (b) older than maxAgeMs. Referenced blobs and
  // fresh unreferenced blobs are always kept so active snapshots never vanish.
  // A later get() on a pruned id yields a structured snapshot_missing error
  // (already handled everywhere as "re-read").
  prune({ maxAgeMs = 30 * 24 * 3600 * 1000, dryRun = false } = {}) {
    this._ensure();
    const idx = this._index();
    const referenced = new Set();
    for (const list of Object.values(idx.paths || {})) {
      for (const e of list) if (e && typeof e.blob_id === 'string') referenced.add(e.blob_id);
    }
    const cutoff = Date.now() - maxAgeMs;
    const removed = [];
    let bytesFreed = 0;
    let scanned = 0;
    let dirents;
    try { dirents = fs.readdirSync(this.blobsDir); } catch { dirents = []; }
    for (const f of dirents) {
      if (!/^[0-9a-f]{64}\.snap$/.test(f)) continue;
      const id = f.slice(0, 64);
      scanned++;
      if (referenced.has(id)) continue;
      let st;
      try { st = fs.statSync(path.join(this.blobsDir, f)); } catch { continue; }
      if (st.mtimeMs >= cutoff) continue;
      removed.push({ blob_id: id, bytes: st.size, ageMs: Date.now() - st.mtimeMs });
      bytesFreed += st.size;
      if (!dryRun) {
        try { fs.unlinkSync(path.join(this.blobsDir, f)); } catch { /* raced */ }
      }
    }
    return {
      scanned, kept: scanned - removed.length, removed, bytes_freed: bytesFreed, dry_run: dryRun,
    };
  }

  canonPath(p) {
    let r;
    try { r = fs.realpathSync(p); } catch { r = path.resolve(p); }
    return r;
  }
}