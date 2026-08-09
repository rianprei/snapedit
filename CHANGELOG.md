# Changelog

All notable changes to snapedit are documented here. Format based on
[Keep a Changelog v1.1.0](https://keepachangelog.com/en/1.1.0/). Project
adheres to [Semantic Versioning](https://semver.org/) established at v1.0.0.

## 1.0.0 — 2026-08-09

Production-ready release after a full adversarial audit (safety,
concurrency, store, MCP, token behavior).

### Added

- `store prune [--days N] [--dry-run]` — explicit GC, blobs are only ever
  removed when unreferenced *and* older than the cutoff; referenced blobs
  and fresh unreferenced blobs always survive; pruned ids surface
  `snapshot_missing`.
- 55-test suite (unit + fuzz + concurrency via real subprocesses).

### Changed

- `apply_snapshot_patch`: new `ambiguous` refusal class. If the hunk text
  matches more than one line-window in the live file, the patch is
  **refused with zero writes** instead of picking the first occurrence.
- `locate_hunk`: returns `from_line:null/to_line:null` for `ambiguous`,
  `partial`, `not_found` — never leaks a guess-coordinate.
- Ambiguity gate moved **inside** the lock, evaluated before any merge /
  temp / write side effect, so no refusal can race a writer in.
- MCP input validation: `bad_arg` for malformed tool call, `-32600` for
  invalid JSON-RPC frames (server stays alive), `isError:true` for
  non-`ok` applies.
- EACCES on lock-dir creation → structured `lock_unwritable`.

### Fixed

- `put()` was race-vulnerable (EEXIST lost the entire apply) — now EEXIST
  is tolerated and idempotent, by construction content-addressed blobs are
  identical bytes.
- `locate_hunk` former O(n) scan on large files — O(1)-per-window
  bounded scan (100-line hunk on 100k lines in ms).
- Path-like `blob_id`s could reach the filesystem: rejected to `bad_blob`
  (`^[0-9a-f]{64}$` only).
- Merge edge: repeat ops overlapping the hunk must conflict, never silently
  drop the patch.

### Safety

- Invariant: `match_count != 1  →  write == false`, proven byte-for-byte
  (sha256 before == sha256 after) for every refusal; fuzz covers
  0/1/2/3/5/10+ occurrences.
- `count_line_matches` matches the exact line *array* (not substring/join),
  eliminating prefix (`targetX` vs `target`) false positives and `""`-line
  artifacts.
- Concurrency suite T1–T7: 30 processes, 0 lost writes, stale-lock
  recovery proven.
- 200k-line apply runtime < 600 ms (mid-file).

## 0.1.0 — 2026-07-14 (pre-release, private)

Initial CLI + MCP server + 3-way merge. Verified manually, no formal audit.