'use strict';

// snapedit CLI. Commands:
//   read <file> [--page N] [--page-size N]
//   apply <file> <blob_id> <from> <to> --content <text>|--content-file <f>
//   locate <file> <blob_id> <from> <to>
//   mcp                          (stdio MCP server)
//   store-path
//   store prune [--days N] [--dry-run]   drop unindexed blobs older than N days

import fs from 'node:fs';
import os from 'node:os';
import { readSnapshot, applySnapshotPatch, locateHunk, SnapError } from './snapshot.js';
import { serveMCP } from './mcp.js';
import { Store } from './store.js';

function usage() {
  console.log(`snapedit — snapshot edits: send NEW content only

  read <file> [--page N] [--page-size N]   snapshot JSON (blob_id + numbered lines)
  apply <file> <blob_id> <from> <to> --content <text>
                                           apply NEW text at snapshot lines from..to (1-based)
  locate <file> <blob_id> <from> <to>      map snapshot lines -> live file lines
  mcp                                     stdio MCP server (read_snapshot / apply_snapshot_patch / locate_hunk)
  store-path`);
}

function parseArgs() {
  const out = {};
  const a = process.argv;
  for (let i = 3; i < a.length; i++) {
    const cur = a[i];
    if (cur === '--content') out.content = a[++i];
    else if (cur === '--content-file') out.contentFile = a[++i];
    else if (cur === '--page') out.page = Number(a[++i]);
    else if (cur === '--page-size' || cur === '--size') out.pageSize = Number(a[++i]);
    else if (cur === '--days') out.days = Number(a[++i]);
    else if (cur === '--dry-run') out.dryRun = true;
    else if (!cur.startsWith('--')) {
      if (out.pos === undefined) out.pos = [];
      out.pos.push(cur);
    }
  }
return out;
  }

function main() {
  const cmd = process.argv[2];
  if (!cmd) { usage(); return; }
  const store = new Store(process.env.SNAPEDIT_DIR || os.homedir() + '/.snapedit');
  const args = parseArgs();
  const pos = args.pos || [];
  const fail = (msg) => { process.stderr.write(msg + '\n'); process.exit(2); };
  const out = (obj, exitCode) => {
    process.stdout.write(JSON.stringify(obj, null, 2) + '\n');
    process.exit(exitCode || 0);
  };

  try {
    if (cmd === 'read') {
      if (pos.length < 1) fail('usage: snapedit read <file>');
      const r = readSnapshot(pos[0], { page: args.page || 0, page_size: args.pageSize || 300 }, store);
      out(r);
    } else if (cmd === 'apply') {
      if (pos.length < 4) fail('usage: snapedit apply <file> <blob_id> <from> <to> --content <text>');
      const [file, blob, fromS, toS] = pos;
      const from = Number(fromS), to = Number(toS);
      let content = args.content;
      if (content === undefined && args.contentFile) content = fs.readFileSync(args.contentFile, 'utf8');
      if (content === undefined) fail('missing --content or --content-file');
      const r = applySnapshotPatch(file, blob, Number(fromS), Number(toS), content, store);
      out(r);
    } else if (cmd === 'locate') {
      if (pos.length < 4) fail('usage: snapedit locate <file> <blob_id> <from> <to>');
      const [file, blob, fromS, toS] = pos;
      const r = locateHunk(file, blob, Number(fromS), Number(toS), store);
      out(r);
    } else if (cmd === 'mcp') {
      serveMCP(store);
    } else if (cmd === 'store-path') {
      out({ dir: store.dir });
    } else if (cmd === 'store' && (pos[0] || '') === 'prune') {
      const days = args.days === undefined ? 30 : args.days;
      if (!Number.isFinite(days) || days < 1) fail('invalid --days');
      const r = store.prune({ maxAgeMs: days * 24 * 3600 * 1000, dryRun: !!args.dryRun });
      out(r);
    } else {
      usage();
      process.exit(2);
    }
  } catch (err) {
    if (err instanceof SnapError) {
      out({ ok: false, kind: err.kind, message: err.message, detail: err.detail }, 1);
    } else {
      process.stderr.write((err && err.stack) || String(err));
      process.exit(1);
    }
  }
}

main();