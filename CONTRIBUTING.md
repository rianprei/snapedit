# Contributing

Thanks for helping snapedit. Short and direct.

## Setup

```
git clone <your fork url>
cd snapedit
node --test test/*.test.js   # no deps, plain Node >= 18
```

## Rules

1. **Never break an existing test.** The suite pins adversarial invariants;
   "did the old test burn?" is a red flag, not an excuse.
2. **Every behavior change carries a regression test** with the invariant in
   its name (safety:, concurrency E:, store:, etc.).
3. **No propagation announcements / telemetry (unless for you)**, no comments
   in code unless they explain an invariant (the existing `try/catch` for
   EEXIST is a living example).
4. New failure modes: add a `SnapError` kind column wherever it fits
   (`docs/PROTOCOL.md` table).
5. Tools must remain deterministic: no time-of-check/time-of-use holes; the
   ambiguity gate belongs inside the lock.
6. CLI/MCP outputs stay 100% JSON on success and structured on failure —
   no stray printable text on stdout.

## Review checklist (for PRs)

- [ ] `npm test` green (all)
- [ ] invariant restated in test name — not in comments
- [ ] no unwarranted new deps
- [ ] Windows/macOS reads documented if touched

## Scope

Don't fight the design: no AST, no linting, no auto-formatting. The project
moves *lines*, keeps the old text out of the wire, and never guesses.