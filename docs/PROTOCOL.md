# snapedit Protocol

All bodies travel as JSON over stdio (JSON-RPC 2.0 style), i.e. the MCP
server at `snapedit mcp`, or the CLI equivalents `read` / `apply` / `locate`.

Ranges are **snapshot coordinates: 1-based, inclusive**. The snapshot lives
in a content-addressed store: `blob_id = sha256(byte content)`. A snapshot is
immutable — a given `blob_id` always means the exact same bytes, verified on
read.

## Tools

### read_snapshot (CLI: `read`)

Inputs:

| field      | type    | description                          |
|------------|---------|--------------------------------------|
| `path`     | string  | absolute path (canonicalized)        |
| `page`     | integer | 0-based, default 0                   |
| `page_size`| integer | default 300                          |

Returns:

```json
{
  "blob_id": "075d…b9",
  "total_lines": 17,
  "page": 0,
  "lines": [ { "n": 1, "text": "…" }, … ],
  "eof": false,
  "next_page": 1,
  "eol": "\n"
}
```

- `eol` is `"\n"` or `"\r\n"` (dominant line ending, documented behavior).
- Out-of-range pages return `eof: true` and no lines.
- `eof:true` does not mean the current page was skipped — read the page
  you need, then page onward while `next_page` is non-null.

### apply_snapshot_patch (CLI: `apply`)

Inputs:

| field         | type    | meaning |
|---------------|---------|---------|
| `path`        | string  | target file (absolute, canonicalized) |
| `blob_id`     | string  | from a prior read_snapshot         |
| `from`, `to`  | integer | 1-based inclusive snapshot range  |
| `new_content` | string  | exact replacement text for `[from..to]` (multiline ok) |

Behavior:

1. Load snapshot (verifiable hash) and the live file.
2. If live == snapshot bytes → **fast path**: splice at coordinates, done.
3. Else → **3-way merge**: base = snapshot, ours = live file, patch = our
   replacement hunk in snapshot coordinates. `snapshot.js` anchors and
   replays; anything inside the hunk that the live file changed with
   different content → conflict, no write.
4. **Ambiguity gate**: if the hunk text matches more than one line-window in
   the live file, the apply is refused with `mode:"ambiguous"` — the caller is
   instructed to re-read. There is never a guessed write.

Success:

```json
{ "ok": true, "mode": "fast" | "merged",
  "new_blob_id": "…", "from": 2, "to": 4, "written_lines": 3 }
```

Conflict (no write):

```json
{ "ok": false, "mode": "conflict",
  "conflicts": [ { "base": [2,3], "ours": [2,3],
                   "ours_preview": "different text   ", "patch_preview": "what you wanted",
                   "kind": "overlap_content_differs" } ],
  "hint": "live file changed in the hunk region…" }
```

Refused ambiguity (no write):

```json
{ "ok": false, "mode": "ambiguous",
  "detail": { "locate": { "match_count": 2, "first_line": 4 } },
  "hint": "hunk text appears more than once in the live file — re-read with a wider hunk" }
```

Structured errors (all covered in snapshot.js / store.js):

| kind                              | meaning                                        |
|-----------------------------------|------------------------------------------------|
| `snapshot_missing`                | blob not in store (old / pruned) → re-read     |
| `corrupt_snapshot`                | blob failed content hash verification          |
| `bad_blob`                        | blob_id is not `^[0-9a-f]{64}$` — rejected     |
| `range_out_of_snapshot`           | from/to outside the snapshot                   |
| `range_bad`                       | from > to etc.                                  |
| `lock_unwritable`                 | lock dir could not be created (e.g. EACCES)    |
| `lock_contention` / `lock_stale`  | cross-process lock frame issues                |
| `bad_arg`                         | MCP: tool args missing/typed wrong             |

No error path — no write. Conflict details always include both side previews.

### locate_hunk (CLI: `locate`)

Maps snapshot lines to live-file lines so the agent can decide whether to
re-read:

```json
{ "from_line": 3, "to_line": 4, "exact": true }
```

Classification (no coordinates for ambiguous or missing — never leaks a
guess):

| classification | from_line | to_line | meaning |
|----------------|-----------|---------|---------|
| `unique` | int  | int    | exact match of the whole window, a single occurrence |
| `ambiguous` | `null` | `null` | hunk text appears ≥ 2 times; caller must widen |
| `partial`  | `null` | `null` | only the first line anchored — treat as re-read |
| `not_found`| `null` | `null` | nothing matched — treat as re-read |

## JSON-RPC validity

The MCP server always speaks valid JSON-RPC 2.0:

- malformed request body → `-32600 Invalid Request` (server stays alive)
- unknown method → `-32601 Method not found`
- invalid args → `kind: "bad_arg"`
- apply that is refused → `isError: true` with the structured result

## Environment

| variable        | purpose                             |
|-----------------|-------------------------------------|
| `SNAPEDIT_DIR`  | store root (default `~/.snapedit`)  |
| `SNAPEDIT_DEBUG`| (if implemented) verbose logging    |

## What this protocol deliberately does *not* do

- No AST parsing, no linters, no codegen. It moves *lines*.
- No full-file upload on apply — the old text is never transmitted.
- No automatic GC of snapshots (see `store prune` — explicit only).