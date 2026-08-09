# Architecture

```
┌─────────────┐   stdio JSON-RPC    ┌──────────────────────────────┐
│   Agent     ├─────────────────────►│  src/mcp.js   (MCP server)   │
│ (Claude /   │   read/apply/locate   └───────────┬────────────────┘
│  OpenCode)  │                                   │
└─────────────┘                                   ▼
                                        ┌──────────────────────┐
                                        │   src/snapshot.js    │
                                        │ readSnapshot /        │
                                        │ applySnapshotPatch / │
                                        │ locateHunk / lock     │
                                        └──────┬───────────┬────┘
                                               │           │
                                      ┌────────▼───┐   ┌───▼──────────┐
                                      │ src/store.js│  │ src/diff.js  │
                                      │ sha256/…    │  │ Myers O(ND)  │
                                      │ blobs+index │  └──────┬───────┘
                                      └────────────┘          ▼
                                                      ┌──────────────┐
                                                      │ src/merge3.js│
                                                      │ 3-way merge  │
                                                      └──────────────┘
```

## Modules

| module | responsibility |
|--------|----------------|
| `src/store.js` | content-addressed blob store: `sha256`, `get` (hash-verified), `put` (EEXIST-tolerant, idempotent across processes), recency index (`_record`/`recentFor`), `prune` (explicit GC), `canonPath` |
| `src/diff.js` | Myers diff (O(ND)) over line arrays |
| `src/merge3.js` | 3-way merge in base coordinates: split, replay ours-vs-base, hunk in base coords, conflict detection with previews |
| `src/snapshot.js` | the three tools — read routes through store; apply does fast-path splice or merged 3-way under a cross-process lock; ambiguity gate (countLineMatches); locate classifies unique/ambiguous/partial/not_found |
| `src/mcp.js` | stdio JSON-RPC 2.0 talk: init, tools/list, tool call; input validation → `bad_arg`/-32600; `isError` on refusal |
| `src/cli.js` | thin arg parser on top of the same three functions; `read/apply/locate/mcp/store-path/store prune` |
| `bin/snapedit` | sh wrapper → node `src/cli.js` |

## Write path (apply)

Under a **cross-process lock** (named lock dir keyed by canonical path):

1. Load snapshot (verify hash) and live file.
2. Fast path if live == snapshot bytes (splice at snapshot coords).
3. Otherwise 3-way merge (base = snapshot, live = ours) — replay patch,
   conflict on overlap-content-differ.
4. Gate: refuse if hunk `match_count != 1` (ambiguity) — zero writes.
5. Atomic write: temp file in the same directory + `rename`.
6. Record new snapshot in the store; index entry per path key.

All of this happens inside the lock, so two parallel applies on the same file
serialize; disjoint range changes compose via the merge.

## Concurrency model

- Lock: `lock_unwritable` if dir creation fails; `lock_held` when another
  process holds the lock; stale lock recovery (dead process) — tested T1–T7,
  30 processes, 0 files lost.
- Parallel applies on disjoint ranges: both succeed, no data lost (Test A).
- Parallel applies same range: conflict reported, never corrupted write (Test B).

## Store layout

```
$SNAPEDIT_DIR (default ~/.snapedit)
├── blobs/<sha256>.snap      # immutable content-addressed blobs
├── index.json                # { version, paths: { path: [{blob_id, at, via}…] } }
```

Index keeps the 8 more recent snapshots per path (recency) — `MAX_INDEXED_PER_PATH`.

## Ambiguity gate (why it's safe)

`locateHunk` computes `countLineMatches` — the hunk window's **exact line
array** matches in the live file. If `≠ 1`, the merge path would have to pick
an occurrence by guess; the gate refuses instead, keeping provable byte
identity (test `sha256 before == sha256 after`). The only writes ever are
coordinate-exact (fast path since snapshot, or merged with unique anchor).

## Why it stays small

- No dependencies — plain Node ≥18 ESM.
- No grammar, no parsers. Lines in, lines out.
- No re-sending of the old text — the *token* win lives here.