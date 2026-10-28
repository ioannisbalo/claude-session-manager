# In-place branches, with worktrees as the opt-in

**Supersedes the default path of** `2026-10-26-worktrees-and-repos-design.md`.
That spec stands as written for what a worktree task does; this one changes
which tasks get one.

## Why

Phase 3 assumed the branch is the unit of isolation. For git it is. For this
user's actual loop it is not: the unit is the *configured project* — venv,
`.idea`, `.db-secret`, `docker-compose.yml`, caches — and a worktree isolates
the cheap half (source files) while forcing the expensive half to be rebuilt.

Measured against the real repos after one day of use:

- `.idea` is untracked in `bpas`, so a worktree gets no IDE configuration at
  all, and `misc.xml` in the main checkout names a globally-registered SDK
  bound to that checkout's `.venv`. Neither half can be inherited.
- `bpas` is Poetry, which keys its venv cache by project path. A new worktree
  path is a full install, not a cache hit.
- A real task spanned five repos, so the cost is paid five times for one ticket.

Isolation only pays when something is contended. The rest of the time an
in-place branch costs seconds and everything already works.

## The rule

`useWorktree` is a per-task boolean, set by the user at creation, **default
off**. It is not inferred.

An earlier draft escalated to a worktree automatically when another task held
the repo. Rejected on two grounds. It makes the same task behave differently
depending on what else happens to be running, which is bad in a tool used
daily; and the two paths cost wildly different amounts — seconds against a
Poetry install plus IDE setup — so silently choosing the expensive one is a
decision the user should make, not discover.

Automatic detection is kept. Automatic *action* is not: a detected conflict
blocks and names what it found, and the user decides.

## `useWorktree: true`

Exactly Phase 3, unchanged.

## `useWorktree: false` (the default)

`+ session` creates or switches the task's branch **in the real checkout** of
every repo on the task, then opens one session.

This is the only destructive operation in either design. A worktree is purely
additive; branching in place touches the directory the user has open in an IDE.
So it is guarded, and the guard runs over **every** repo before **any** repo is
touched:

| Condition | Result |
|---|---|
| Not a git repo, or not the repo root | Refuse, name the path |
| Tree has staged or unstaged changes to tracked files | Refuse, name the repo |
| Rebase, merge, cherry-pick or bisect in progress | Refuse, name the operation |
| `HEAD` is detached | Refuse — switching would lose the user's place |
| Another *non-done, in-place* task with a **running session** lists this repo | Refuse, name that task |

Untracked files do not block. Ignored files are invisible to git anyway (which
is what makes `.venv` and `.idea` survive a switch), and a genuinely untracked
scratch file carries across a switch harmlessly.

Nothing is ever forced and nothing is stashed on the user's behalf. A refusal
leaves every repo exactly as it was and starts no session.

Once the pre-pass passes, each repo is fetched, and the branch is created from
`origin/HEAD` if absent or switched to if present. If a switch fails partway —
git refusing because the branch is checked out in another worktree is the
expected case — every repo already switched is returned to the branch it was
on, and no session starts.

## Where the session opens

The deepest directory that has **every** repo as a direct child; the repo
itself when there is one; the first repo when they do not share a parent. This
matches the user's stated multi-repo habit of working from the parent directory.

## Cleanup on done

Worktree tasks: unchanged from Phase 3.

In-place tasks: **nothing**. The branch lives in the user's own checkout and
may hold unpushed work; deleting it is not this app's call, and the branch the
user is standing on cannot be deleted anyway. Marking an in-place task done
leaves git untouched.

## Not in this change

Splitting a task's repos into "will edit" and "need present". Real and probably
worth more than this change, but doing both at once would confound what daily
use is testing.
