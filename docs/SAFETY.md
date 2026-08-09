# Safety & invariants

snapedit's contract: **a write happens only when the outcome is
deterministic and provable.** Anything unsure → structured refusal, zero
writes. Below, each property with the adversarial tests that pin it.

## Ambiguity gate (text appears twice → never guess)

- Invariant: `match_count != 1  →  write == false` (`countLineMatches` on the
  exact line array).
- The gate sits inside the lock, before merge/tmp/write (branch ordering is
  irrelevant: gate checked in apply before any write side effect).
- `locate_hunk` emits `ambiguous` with `from_line:null/to_line:null` — no
  coordinates leak to the caller when it could be guessing.
- Pinned by tests: 0/1/2/N-occurrence fuzz, 10 identical occurrences, `match_count`
  computed against the real live file (`targetX`≠`target`), repeated content
  at start/end, empty lines, unicode lines, and the byte-identity test
  (`sha256 before == sha256 after` on every refusal).

## Byte-level safety

- Atomic write: temp file in the same directory + `rename` — a concurrent
  reader never sees partial content; `fsync` on close boundary.
- Blob content verified by `sha256` on every read (`corrupt_snapshot` if
  mismatch).
- Store writes use `wx` (no overwrite); EEXIST lost-race is tolerated because
  content-addressable blobs are identical by construction.

## Range & type validation

- 1-based inclusive ranges; `from>to`, out-of-snapshot → structured
  `range_out_of_snapshot` / `range_before_start` refused.
- `blob_id` must match `^[0-9a-f]{64}$` — anything else is a `bad_blob`
  rejection (no path-like ids can ever reach the filesystem; no traversal).

## Locking & concurrency

- Cross-process lock dir per canonical path; `lock_unwritable` when the lock
  dir cannot be created (context-sensitive errors, e.g. read-only dirs vs.
  typed message), `lock_held` while another process holds it,
  stale-lock recovery for dead processes.
- Tests T1–T7: 30 concurrent processes, 0 lost, no deadlocks, stale lock
  from dead PID recovered automatically.

## MCP robustness

- Malformed frame → `-32600 Invalid Request`, tool args validation → `bad_arg`,
  unknown method → `-32601`. Server never crashes; output stay JSON-RPC.
- apply refusals → `isError:true` (JSON-RPC still valid).

## Store growth (documented limitation, never violates the others)

- Snapshots are never garbage-collected automatically. That would require
  reachability knowledge; eviction is explicit only (`store prune
  [--days N] [--dry-run]`) and a pruned id yields `snapshot_missing` (a
  re-read instruction), not corruption.

## Known behavior notes

- `SNAPEDIT_PRUNE_UNREFERENCED`/`days` semantics: only blobs with no index
  entry anywhere are candidates regardless of age; referenced blobs are
  never pruned (`prune` clé; test asserts the live snapshot survives).
- Read-only file (`0444`) in a *writable* directory: atomic rename (POSIX)
  still applies and changes the mode to `0644` — documented, won't be
  "fixed" (done to keep atomics and cross-platform).
- Hard-links: untested on Android; symlink targets are canonicalized.

## What has been audited

- 55 tests, incl. fuzz (ambiguous/unique) and adversarial merge cases
  (disproportional op overlapping the hunk must conflict, never silently
  skip the patch).
- oracle (merged against golden outputs) — see test/snapedit.test.js.
- Concurrency suite A–E with real subprocesses.