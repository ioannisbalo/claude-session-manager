# Repos and Worktrees (Phase 3) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Picking up a task with repos creates a worktree in each on one shared branch and opens a session at their shared root.

**Architecture:** Six tasks. Naming is pure and lives in `app-state-logic.ts`. Git lives in a new main-process module `src/worktree.ts`, split into primitives and the all-or-nothing policy that uses them, and tested against real temporary repositories because the risky behaviour is git's. The renderer then gets the `ticketKey` field, the `+ session` trigger, and cleanup on done.

**Tech Stack:** TypeScript 7.0.2 (strict), Vitest 5.0.5, Electron 44, git 2.54. No new dependencies — git runs through `child_process.execFileSync`.

**Spec:** `docs/superpowers/specs/2026-10-26-worktrees-and-repos-design.md`

## Global Constraints

- Pure, renderer-shared logic lives **only** in `src/app-state-logic.ts`. Git touches disk and the network, so it lives in `src/worktree.ts`, which the main process alone imports — it must never reach the `TaskLogic` bundle.
- Every shape the renderer uses must be mirrored in `src/renderer/types.d.ts`, including additions to `TaskLogic` and `ElectronAPI`.
- No `Date.now()` in `src/app-state-logic.ts`; time is an injected `now: number`.
- `ticketKey` and `worktrees` are optional, so **no `SAVED_STATE_VERSION` bump** — a task written before this phase has neither.
- Base ref is `origin/HEAD` after a `git fetch`, **never** current HEAD and never a hardcoded `master`/`main`. Unset `origin/HEAD` stops with a message naming `git remote set-head origin -a`.
- Creation is all-or-nothing: every worktree succeeds or the ones made in that attempt are removed, no session starts, and the failure names the repo and the reason.
- `git worktree remove` is never passed `--force`. A dirty tree refusing removal is the correct outcome.
- A branch is never deleted.
- Worktree root is `~/.claude-session-manager/worktrees/`, laid out `<task-id>-<branch>/<repo-name>/`.
- Build is `npm run build`; tests are `npm test`. The renderer has no tests: its gate is a clean build plus a manual run.

## Review Focus

Failure modes the spec implies that the obvious tests would miss. Each has a test assigned to the task that owns the code.

1. **A branch that exists but belongs to a different task must not be hijacked.** Reuse only when the branch is recorded in this task's `worktrees`; otherwise stop. Task 3.
2. **One repo of several failing must leave nothing behind** — the trees created in that attempt are removed and no session starts. Task 3.
3. **A dirty worktree must refuse removal and say so**, rather than being forced. Task 2.
4. **A title that slugifies to nothing** (punctuation only) must still produce a legal branch name. Task 1.
5. **`origin/HEAD` unset must stop with the repair named**, not fall back to a guessed default. Task 2.

---

### Task 1: Naming — slug, branch, and the new Task fields

**Files:**
- Modify: `src/app-state-logic.ts`
- Test: `src/app-state-logic.test.ts`

**Interfaces:**
- Consumes: `Task`, `TaskFields` from Phase 2d
- Produces:
  - `export interface TaskWorktree { repo: string; path: string; branch: string }`
  - `Task` gains `ticketKey?: string` and `worktrees?: TaskWorktree[]`; `TaskFields` gains `ticketKey?: string`
  - `export function taskSlug(title: string): string`
  - `export function taskBranchName(task: Pick<Task, 'id' | 'title' | 'ticketKey'>): string`

- [ ] **Step 1: Write the failing tests**

```typescript
describe('taskSlug', () => {
  it('lowercases and joins words with single dashes', () => {
    expect(taskSlug('Fix  webhook   RETRY')).toBe('fix-webhook-retry');
  });

  it('collapses punctuation and trims leading and trailing dashes', () => {
    expect(taskSlug('  --Fix: the "retry" bug!  ')).toBe('fix-the-retry-bug');
  });

  it('truncates to 40 characters at a dash boundary', () => {
    const slug = taskSlug('upgrade the async kafka consumer library across every service');
    expect(slug.length).toBeLessThanOrEqual(40);
    expect(slug.endsWith('-')).toBe(false);
    expect(slug).toBe('upgrade-the-async-kafka-consumer-library');
  });

  it('returns empty for a title with nothing slugifiable', () => {
    expect(taskSlug('!!! ???')).toBe('');
  });
});

describe('taskBranchName', () => {
  it('joins the ticket key and the slug', () => {
    expect(taskBranchName({ id: 'task-7', title: 'Fix retry', ticketKey: 'BLOC-6019' }))
      .toBe('BLOC-6019-fix-retry');
  });

  it('uses the slug alone when there is no ticket key', () => {
    expect(taskBranchName({ id: 'task-7', title: 'Fix retry' })).toBe('fix-retry');
  });

  // Review Focus #4
  it('falls back to the task id when the title slugifies to nothing', () => {
    expect(taskBranchName({ id: 'task-7', title: '!!! ???' })).toBe('task-7');
    expect(taskBranchName({ id: 'task-7', title: '!!!', ticketKey: 'BLOC-1' })).toBe('BLOC-1-task-7');
  });
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npm test`
Expected: FAIL — `taskSlug is not a function`.

- [ ] **Step 3: Add the types and implement both functions in `src/app-state-logic.ts`**

`taskSlug`: lowercase, replace each run of non-alphanumeric characters with `-`, trim `-` from both ends, then truncate to 40 characters cutting back to the last `-` so no word is split and no trailing `-` remains. These rules are also what keep the result a legal git ref.

Extend `createTask` and `updateTask` to carry `ticketKey` through `TaskFields`, exactly as the Phase 2d fields are carried, and `toTask` to read `ticketKey` (string) and `worktrees` (array of objects with three string fields) off a saved file.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npm run build && npm test`
Expected: build clean, all tests pass.

- [ ] **Step 5: Commit**

```bash
git add src/app-state-logic.ts src/app-state-logic.test.ts
git commit -m "feat: add ticketKey, worktrees and branch naming to Task"
```

---

### Task 2: Git primitives

**Files:**
- Create: `src/worktree.ts`, `src/worktree.test.ts`

**Interfaces:**
- Consumes: `TaskWorktree` from Task 1
- Produces:
  - `export class WorktreeError extends Error { constructor(message: string, readonly repo: string) }`
  - `export function isGitRepo(repoPath: string): boolean`
  - `export function resolveBaseRef(repoPath: string): string` — returns e.g. `origin/master`; throws `WorktreeError` when `origin/HEAD` is unset
  - `export function fetchRepo(repoPath: string): string | null` — returns a warning message when the fetch failed, `null` when it succeeded. It does **not** throw: being offline must not block work, and `origin/HEAD` is usually still fine
  - `export function branchExists(repoPath: string, branch: string): boolean`
  - `export function addWorktree(repoPath: string, worktreePath: string, branch: string, baseRef: string | null): void` — `baseRef === null` attaches to an existing branch instead of creating one
  - `export function removeWorktree(worktreePath: string): void` — throws `WorktreeError` when git refuses
  - `export function worktreeRoot(): string` — `~/.claude-session-manager/worktrees`
  - `export function repoWorktreePath(root: string, taskId: string, branch: string, repoPath: string): string`

All git calls use `execFileSync('git', [...], { cwd })` so no argument is shell-interpreted.

- [ ] **Step 1: Write the test helper and the failing tests**

The helper builds a real repository, because the behaviour under test is git's:

```typescript
/** A clone with one commit, so origin/HEAD is set the way a real clone has it. */
function makeRepo(name: string): string   // returns the clone's path under a per-test tmp dir
```

Build it as: `git init` an origin, commit a file, then `git clone` it — cloning is what sets `origin/HEAD`. Configure `user.email`/`user.name` locally so commits work on a machine without global git config.

```typescript
it('resolves the base ref from origin/HEAD', () => {
  expect(resolveBaseRef(makeRepo('a'))).toMatch(/^origin\/(master|main)$/);
});

// Review Focus #5
it('throws naming the repair when origin/HEAD is unset', () => {
  const repo = makeRepo('b');
  execFileSync('git', ['remote', 'set-head', 'origin', '-d'], { cwd: repo });
  expect(() => resolveBaseRef(repo)).toThrow(/set-head/);
});

it('creates a worktree on a new branch from the base ref', () => {
  const repo = makeRepo('c');
  const wt = path.join(tmp, 'wt-c');
  addWorktree(repo, wt, 'feature-x', resolveBaseRef(repo));
  expect(fs.existsSync(path.join(wt, '.git'))).toBe(true);
  expect(branchExists(repo, 'feature-x')).toBe(true);
});

it('attaches to an existing branch when baseRef is null', () => {
  const repo = makeRepo('d');
  execFileSync('git', ['branch', 'feature-y'], { cwd: repo });
  const wt = path.join(tmp, 'wt-d');
  addWorktree(repo, wt, 'feature-y', null);
  expect(fs.existsSync(wt)).toBe(true);
});

it('removes a clean worktree', () => { /* add, then removeWorktree, expect the path gone */ });

// Review Focus #3
it('refuses to remove a worktree with uncommitted changes', () => {
  const repo = makeRepo('f');
  const wt = path.join(tmp, 'wt-f');
  addWorktree(repo, wt, 'feature-z', resolveBaseRef(repo));
  fs.writeFileSync(path.join(wt, 'dirty.txt'), 'uncommitted');
  expect(() => removeWorktree(wt)).toThrow(WorktreeError);
  expect(fs.existsSync(wt)).toBe(true);
});

it('reports a path that is not a git repository', () => {
  expect(isGitRepo(tmp)).toBe(false);
});

it('builds the worktree path as <root>/<task-id>-<branch>/<repo-name>', () => {
  expect(repoWorktreePath('/r', 'task-7', 'BLOC-1-fix', '/Users/me/projects/blockchain/api'))
    .toBe('/r/task-7-BLOC-1-fix/api');
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npm test -- worktree`
Expected: FAIL — the module does not exist.

- [ ] **Step 3: Implement `src/worktree.ts` to the Interfaces signatures**

`resolveBaseRef` reads `git symbolic-ref --short refs/remotes/origin/HEAD`; a non-zero exit means unset, and the thrown message must contain `git remote set-head origin -a`. `removeWorktree` runs `git worktree remove <path>` **without** `--force` and wraps a non-zero exit in `WorktreeError` carrying git's own stderr, which already explains a dirty tree.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npm run build && npm test`
Expected: build clean, all tests pass.

- [ ] **Step 5: Commit**

```bash
git add src/worktree.ts src/worktree.test.ts
git commit -m "feat: add git worktree primitives"
```

---

### Task 3: All-or-nothing orchestration

**Files:**
- Modify: `src/worktree.ts`, `src/worktree.test.ts`

**Interfaces:**
- Consumes: every primitive from Task 2; `TaskWorktree` from Task 1
- Produces:
  - `export function createTaskWorktrees(opts: { repos: string[]; root: string; taskId: string; branch: string; existing: TaskWorktree[] }): { worktrees: TaskWorktree[]; warnings: string[] }` — throws `WorktreeError` after removing anything it created in this attempt. `warnings` carries the non-fatal ones, a failed fetch being the expected case
  - `export function removeTaskWorktrees(worktrees: TaskWorktree[]): Array<{ worktree: TaskWorktree; reason: string }>` — returns the ones that could not be removed rather than throwing, since a dirty tree is a report, not a failure of the operation

- [ ] **Step 1: Write the failing tests**

```typescript
it('creates a worktree per repo on one shared branch', () => {
  const repos = [makeRepo('m1'), makeRepo('m2')];
  const { worktrees } = createTaskWorktrees({ repos, root: tmp, taskId: 'task-1', branch: 'shared-x', existing: [] });
  expect(worktrees).toHaveLength(2);
  expect(worktrees.every(w => w.branch === 'shared-x')).toBe(true);
  expect(worktrees.every(w => fs.existsSync(w.path))).toBe(true);
});

it('warns but still creates when the fetch fails', () => {
  const repo = makeRepo('offline');
  // Point origin at nothing so fetch fails while origin/HEAD stays resolvable.
  execFileSync('git', ['remote', 'set-url', 'origin', path.join(tmp, 'gone')], { cwd: repo });
  const result = createTaskWorktrees({ repos: [repo], root: tmp, taskId: 'task-6', branch: 'off', existing: [] });
  expect(result.worktrees).toHaveLength(1);
  expect(result.warnings.join(' ')).toMatch(/fetch/i);
});

// Spec failure table: an unregistered directory in the way must not be written into
it('refuses when the worktree path exists but is not a registered worktree', () => {
  const repo = makeRepo('occupied');
  fs.mkdirSync(path.join(tmp, 'task-7-occ', 'occupied'), { recursive: true });
  expect(() => createTaskWorktrees({ repos: [repo], root: tmp, taskId: 'task-7', branch: 'occ', existing: [] }))
    .toThrow(WorktreeError);
});

// Review Focus #2
it('removes what it made and throws when one repo fails', () => {
  const good = makeRepo('g');
  const bad = path.join(tmp, 'not-a-repo');
  fs.mkdirSync(bad, { recursive: true });
  expect(() => createTaskWorktrees({ repos: [good, bad], root: tmp, taskId: 'task-2', branch: 'b', existing: [] }))
    .toThrow(WorktreeError);
  expect(fs.existsSync(path.join(tmp, 'task-2-b', 'g'))).toBe(false);
});

it('reuses a branch recorded in this task and does not re-create it', () => {
  const repo = makeRepo('r');
  const first = createTaskWorktrees({ repos: [repo], root: tmp, taskId: 'task-3', branch: 'reuse-me', existing: [] }).worktrees;
  removeTaskWorktrees(first);
  const again = createTaskWorktrees({ repos: [repo], root: tmp, taskId: 'task-3', branch: 'reuse-me', existing: first }).worktrees;
  expect(again[0].path).toBe(first[0].path);
});

it('reuses an existing worktree directory that is registered to this task', () => {
  const repo = makeRepo('restart');
  const first = createTaskWorktrees({ repos: [repo], root: tmp, taskId: 'task-8', branch: 'again', existing: [] }).worktrees;
  // The directory is still there — a restart, not an error.
  const second = createTaskWorktrees({ repos: [repo], root: tmp, taskId: 'task-8', branch: 'again', existing: first }).worktrees;
  expect(second[0].path).toBe(first[0].path);
  expect(fs.existsSync(second[0].path)).toBe(true);
});

// Review Focus #1
it('refuses a branch that exists but is not this task\'s', () => {
  const repo = makeRepo('h');
  execFileSync('git', ['branch', 'taken'], { cwd: repo });
  expect(() => createTaskWorktrees({ repos: [repo], root: tmp, taskId: 'task-4', branch: 'taken', existing: [] }))
    .toThrow(/ticketKey/);
});

it('reports a dirty worktree instead of throwing on removal', () => {
  const repo = makeRepo('i');
  const { worktrees } = createTaskWorktrees({ repos: [repo], root: tmp, taskId: 'task-5', branch: 'd', existing: [] });
  fs.writeFileSync(path.join(worktrees[0].path, 'dirty.txt'), 'x');
  const failed = removeTaskWorktrees(worktrees);
  expect(failed).toHaveLength(1);
  expect(fs.existsSync(worktrees[0].path)).toBe(true);
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npm test -- worktree`
Expected: FAIL — `createTaskWorktrees is not a function`.

- [ ] **Step 3: Implement both functions**

`createTaskWorktrees` validates every repo with `isGitRepo` before touching any of them, then per repo: `fetchRepo` (collecting any warning), `resolveBaseRef`, and decide the branch. A target directory that already exists is only acceptable when it appears in `existing` for this repo — a restart; any other occupied path throws, because the app must not write into a directory it does not own. Reuse (`baseRef = null`) only when `branchExists` **and** that repo appears in `existing` with this branch; `branchExists` without that record is the collision case and must throw a message containing `ticketKey`, as the spec's failure table requires. Track what this attempt created and remove it before rethrowing.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npm run build && npm test`
Expected: build clean, all tests pass.

- [ ] **Step 5: Commit**

```bash
git add src/worktree.ts src/worktree.test.ts
git commit -m "feat: create and remove a task's worktrees all-or-nothing"
```

---

### Task 4: `ticketKey` in the modal

**Files:**
- Modify: `src/renderer/index.html`, `src/renderer/app.ts`, `src/renderer/types.d.ts`
- No tests: renderer

**Interfaces:**
- Consumes: `TaskFields.ticketKey` from Task 1
- Produces: the id `#task-modal-ticket`

- [ ] **Step 1: Add the field**

A text input labelled "Ticket", placed between Type and Repos, with placeholder `BLOC-1234`. Mirror `ticketKey` and `worktrees` onto `Task`/`TaskFields` in `types.d.ts`, and add `taskBranchName` to the `TaskLogic` declaration.

- [ ] **Step 2: Carry it through the modal**

Seed it in `fillModalFields` (`?? ''`), and include `ticketKey` in the `TaskFields` object both save paths build — trimmed, and omitted when empty, exactly as `description` is.

- [ ] **Step 3: Verify by hand**

Run: `npm run build && npm test`, then `npm start`.
Confirm: the field saves, survives a restart, and reopening a task written before this phase shows it empty rather than throwing.

- [ ] **Step 4: Commit**

```bash
git add src/renderer
git commit -m "feat: add a ticket key field to the task modal"
```

---

### Task 5: `+ session` creates the worktrees

**Files:**
- Modify: `main.ts`, `preload.ts`, `src/renderer/types.d.ts`, `src/renderer/app.ts`, `src/renderer/appState.ts`
- No tests: renderer and IPC

**Interfaces:**
- Consumes: `createTaskWorktrees`, `worktreeRoot` (Tasks 2–3); `taskBranchName` (Task 1); the existing `session:create-at` handler at `main.ts:231`
- Produces: `window.api.createWorktrees(taskId: string, branch: string, repos: string[], existing: TaskWorktree[]): Promise<{ ok: true; worktrees: TaskWorktree[]; warnings: string[] } | { ok: false; error: string }>`

- [ ] **Step 1: Add the main-process handler**

`ipcMain.handle('worktree:create', …)` calling `createTaskWorktrees` with `worktreeRoot()`. It returns the discriminated union above rather than throwing across IPC, so the renderer can show the message. On `WorktreeError`, `error` is the message, which already names the repo.

- [ ] **Step 2: Expose it on the bridge**

Add `createWorktrees` to `preload.ts` and to `interface ElectronAPI`.

- [ ] **Step 3: Branch the `+ session` handler on whether the task has repos**

In `createTaskHeaderLi`'s `task-session-btn` handler: when `task.repos?.length` is falsy, keep today's directory-picker path unchanged. Otherwise compute the branch with `TaskLogic.taskBranchName(task)`, call `createWorktrees`, and on `ok: false` surface the error and stop — **no session is created**. On success, surface any `warnings` without blocking — a failed fetch is the expected one — store `task.worktrees`, then create **one** session via `createSessionAt` with cwd `<root>/<taskId>-<branch>/`, attach it to the task, re-render and save.

The task root path comes back as the parent of any returned worktree's `path`, so the renderer never rebuilds it.

- [ ] **Step 4: Verify by hand**

Run: `npm run build && npm test`, then `npm start`.
Confirm, with a task carrying two real repos: `+ session` creates both worktrees on one branch under `~/.claude-session-manager/worktrees/`, opens **one** session at their shared parent, and both repos appear as subdirectories there. Then: a task with a repo whose `origin/HEAD` is unset reports the `set-head` fix and creates nothing; a task with one good and one non-repo path leaves **no** directory behind and opens no session.

- [ ] **Step 5: Commit**

```bash
git add main.ts preload.ts src/renderer
git commit -m "feat: create a task's worktrees and open a session at their root"
```

---

### Task 6: Cleanup on done

**Files:**
- Modify: `main.ts`, `preload.ts`, `src/renderer/types.d.ts`, `src/renderer/app.ts`, `src/renderer/appState.ts`
- No tests: renderer and IPC

**Interfaces:**
- Consumes: `removeTaskWorktrees` (Task 3); `advanceTaskStatus` in `appState.ts`
- Produces: `window.api.removeWorktrees(worktrees: TaskWorktree[]): Promise<Array<{ worktree: TaskWorktree; reason: string }>>`

- [ ] **Step 1: Add the handler and bridge entry**

`ipcMain.handle('worktree:remove', …)` returning the failures `removeTaskWorktrees` reports.

- [ ] **Step 2: Remove worktrees when a task becomes done**

In the status-button handler, when the transition is to `done` and `task.worktrees?.length`, call `removeWorktrees` first. Clear `task.worktrees` for the ones removed, **keep** the entries that failed, and surface their reasons — a dirty tree must stay visible rather than silently vanishing from the record.

- [ ] **Step 3: Verify by hand**

Run: `npm run build && npm test`, then `npm start`.
Confirm: marking a task done removes its worktree directories; a worktree with uncommitted changes survives, stays listed on the task, and its reason is shown; the branch still exists in the repo afterwards in both cases.

- [ ] **Step 4: Commit**

```bash
git add main.ts preload.ts src/renderer
git commit -m "feat: remove a task's worktrees when it is done"
```

---

## Done when

- `npm run build` clean and `npm test` green
- A two-repo task creates two worktrees on one branch and opens one session at their shared root
- A failing repo leaves no directory and no session
- Marking the task done removes the trees, keeps the branches, and refuses on a dirty tree
