# Repos and Worktrees (Phase 3) — Known Issues

Carried out of the phase's reviews. Everything here was judged and left
deliberately; nothing is an unexamined gap. The Critical and all Important
findings were fixed before merge.

## Accepted deviations from the spec

- **A branch that exists and is not recorded on this task is reused, not refused.**
  The spec's failure table said stop. That rule proved unenforceable — once
  cleanup deletes `task.worktrees`, a task's own branch is indistinguishable from
  a stranger's without parsing `git worktree list --porcelain` — and enforcing it
  made restarting a completed task impossible while advising `git branch -D` on a
  branch holding unpushed commits. The spec is amended. Consequence: a hand-made
  branch of the same name is attached to. No commits can be lost (`worktree add`
  never rewrites a branch) and git refuses if it is checked out anywhere.

## Known behaviour worth remembering

- **The task-level collision check is broader than it needs to be.** It matches any
  other task with the same branch name, including one with no repos or a disjoint
  repo set, where no real conflict exists. Setting a `ticketKey` clears it, and the
  notice says so. The 40-character slug truncation makes identical slugs from
  different titles likelier than the spec assumed.
- **A leftover worktree that rollback could not remove is not self-healing.** The
  next attempt stops with "already exists and is not a worktree of this task" and
  offers `git worktree remove`. Distinguishing an app-owned registration from a
  stranger's directory needs porcelain parsing; the spec keeps those cases distinct.
- **A surviving (refused) worktree becomes unreachable** once a done task is pushed
  out of the Done section by six newer completions, if all of that task's sessions
  are also gone. The failure notice's closing sentence is the only mitigation — it
  is load-bearing and marked as such in the code. (Originally the 24h window; the
  cap replaced it on 2026-10-28, which changes when this bites, not whether.)
- **`git fetch` runs on the reuse path** where its result is discarded. A wasted
  round-trip, not a correctness problem; the spec requires a fetch every time.
- **Removal prunes repo-wide**, so it also clears other tasks' already-broken
  registrations in that repo.
- **`window.confirm` guards task deletion** — the first blocking dialog in this
  renderer. Defensible for the one destructive-on-disk action; the in-house
  `openTaskModal` could replace it for consistency.

## Test gaps, all structurally safe

- No test pins the branch-checked-out-elsewhere guard, now the only safety net on
  the reuse path. Verified by hand against git 2.54: `fatal: '<branch>' is already
  used by worktree at '<holder>'`, for both a main and a linked worktree. A test
  would pin git's message format, which is brittle.
- No test asserts that a branch this call did **not** create survives rollback.
  Structurally guaranteed by the `created`/`baseRef` guard.
- The numeric-suffix disambiguation fallback is untested (reachable only when 16
  parent levels all collide).

## Not verified at all

Tasks 4, 5 and 6 — the modal field, the `+ session` trigger and cleanup-on-done —
are renderer and IPC code, which this project does not test by design. They carry
**no runtime evidence**. The whole-branch review's Critical finding was something
pressing `+` on a completed task would have surfaced in thirty seconds.
