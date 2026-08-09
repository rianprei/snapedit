'use strict';

// Minimal MCP (Model Context Protocol) stdio server.
// Exposes: read_snapshot, apply_snapshot_patch, locate_hunk.
// Transport: JSON-RPC 2.0 over stdio, one JSON object per line.
// No external SDK dependency; safe for large files (no shell piping).

import readline from 'node:readline';
import { readSnapshot, applySnapshotPatch, locateHunk, SnapError } from './snapshot.js';
import { Store } from './store.js';
import path from 'node:path';
import os from 'node:os';

const SERVER_NAME = 'snapedit';
const VERSION = '0.1.0';

const TOOLS = [
  {
    name: 'read_snapshot',
    description:
      'Read a file and return an immutable content-addressed snapshot (blob_id) with 1-based line numbers. ' +
      'Use blob_id + line numbers for subsequent edits. Supports paging for large files.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'absolute or cwd-relative file path' },
        page: { type: 'integer', description: '0-based page (default 0)' },
        page_size: { type: 'integer', description: 'lines per page (default 300, max 5000)' },
      },
      required: ['path'],
    },
  },
  {
    name: 'apply_snapshot_patch',
    description:
      `Apply an edit WITHOUT sending the old text. Argument 'from'..'to' are 1-based inclusive line numbers FROM THE SNAPSHOT (blob_id). 'new_content' is the exact replacement text (may be multiline). The system locates the hunk by snapshot content, merges 3-way with the live file, and reports conflicts explicitly. Returns new_blob_id.`,
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'file path' },
        blob_id: { type: 'string', description: 'snapshot id returned by read_snapshot' },
        from: { type: 'integer', description: '1-based snapshot line, inclusive' },
        to: { type: 'integer', description: '1-based snapshot line, inclusive' },
        new_content: { type: 'string', description: 'full new text for the hunk (no old text needed!)' },
        page_size: { type: 'integer' },
      },
      required: ['path', 'blob_id', 'from', 'to', 'new_content'],
    },
  },
  {
    name: 'locate_hunk',
    description:
      'Map a snapshot line range to the CURRENT live file coordinates, or report that the anchor is gone. Useful before edits when unsure.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        blob_id: { type: 'string' },
        from: { type: 'integer', description: '1-based inclusive' },
        to: { type: 'integer', description: '1-based inclusive' },
      },
      required: ['path', 'blob_id', 'from', 'to'],
    },
  },
];

function textResult(data, isError = false) {
  return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }], isError };
}

export function serveMCP(store) {
  const rl = readline.createInterface({ input: process.stdin });
  let initialized = false;
  rl.on('line', (line) => {
    const raw = line.trim();
    if (!raw) return;
    let msg;
    try { msg = JSON.parse(raw); } catch {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }) + '\n');
      return;
    }
    if (typeof msg !== 'object' || msg === null || Array.isArray(msg)) {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } }) + '\n');
      return;
    }
    if (msg.method === 'initialize') {
      initialized = false;
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0', id: msg.id,
        result: {
          protocolVersion: '2024-11-05',
          capabilities: { tools: { listChanged: true } },
          serverInfo: { name: path.basename(process.argv[1] || 'snapedit'), version: VERSION },
        },
      }) + '\n');
    } else if (msg.method === 'notifications/initialized') {
      initialized = true;
    } else if (msg.method === 'tools/list') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: TOOLS } }) + '\n');
    } else if (msg.method === 'tools/call') {
      const { name } = msg.params || {};
      const args = (msg.params && msg.params.arguments) || {};
      let data;
      try {
        const badArg = (a) => {
          if (typeof args[a] !== 'string' || !args[a].trim()) return { ok: false, error: 'bad_arg', message: `${a} must be a non-empty string`, detail: { arg: a } };
          return null;
        };
        const fromN = Number(args.from);
        const toN = Number(args.to);
        if (args.from !== undefined && args.to !== undefined && (!Number.isInteger(fromN) || !Number.isInteger(toN)))
          data = { ok: false, error: 'bad_arg', message: 'from and to must be integers', detail: { from: args.from, to: args.to } };
        else if (name === 'read_snapshot') {
          const bad = badArg('path');
          data = bad ? bad : textResult(readSnapshot(args.path, { page: args.page || 0, page_size: Math.min(args.page_size || 300, 5000) }, store));
        } else if (name === 'apply_snapshot_patch') {
          const bad = badArg('path') || (typeof args.blob_id !== 'string' && { ok: false, error: 'bad_arg', message: 'blob_id must be a string' }) ||
            (typeof args.new_content !== 'string' && { ok: false, error: 'bad_arg', message: 'new_content must be a string' });
          if (bad) {
            data = textResult(bad, true);
          } else {
            const res = applySnapshotPatch(args.path, args.blob_id, Number(args.from), Number(args.to), args.new_content, store);
            data = textResult(res, res.ok === false);
          }
        } else if (name === 'locate_hunk') {
          const bad = badArg('path') || (typeof args.blob_id !== 'string' && { ok: false, error: 'bad_arg', message: 'blob_id must be a string' });
          data = bad ? textResult(bad, true) : textResult(locateHunk(args.path, args.blob_id, Number(args.from), Number(args.to), store));
        } else {
          data = textResult({ error: `unknown tool ${name}` }, true);
        }
      } catch (err) {
        if (err instanceof SnapError) data = textResult({ ok: false, error: err.kind, message: err.message, detail: err.detail }, true);
        else data = textResult({ ok: false, error: 'internal', message: err.message }, true);
      }
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: data }) + '\n');
    } else if (msg.id !== undefined && msg.id !== null) {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\n');
    }
  });
  // Terminate cleanly when the client closes the pipe (Claude Code/OpenCode
  // kill the server; leaving the process alive leaks a zombie node).
  rl.on('close', () => process.exit(0));
  process.stdin.on('end', () => process.exit(0));
}