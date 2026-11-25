// Task & sidebar state shared across renderer scripts.
//
// The algorithms live in src/app-state-logic.ts, bundled to app-state-logic.js
// and loaded as the `TaskLogic` global (see index.html). This file holds only
// the renderer's single state object and the impure parts that module cannot
// own: async session re-creation over IPC.
const appState: AppState = {
  tasks: new Map(),
  taskCounter: 0,
};
let dragInProgress = false;
/**
 * True while an inline rename/create input is open. renderSidebar wipes the
 * list with innerHTML = '', and detaching a focused element does not fire
 * blur in Chromium — so a background re-render (a session changing state, say)
 * would silently discard whatever was being typed.
 */
let renameInProgress = false;

function setRenameInProgress(value: boolean): void {
  renameInProgress = value;
}

/** Session ids currently alive, as the pure logic expects them. */
function liveSessionIds(): Set<string> {
  return new Set(sessions.keys());
}

function getTaskForSession(sessionId: string): Task | undefined {
  return TaskLogic.getTaskForSession(appState.tasks, sessionId);
}

function pruneDeadSessions(): void {
  TaskLogic.pruneDeadSessions(appState, liveSessionIds());
}

function getVisibleSessionOrder(): string[] {
  return TaskLogic.getVisibleSessionOrder(appState, liveSessionIds());
}

function detachSession(sessionId: string): void {
  TaskLogic.detachSession(appState, sessionId);
}

/**
 * Backlog starts collapsed on every launch — the spec calls it "a backlog, not
 * a work surface". Deliberately not persisted: resetting to collapsed each
 * launch *is* the desired default.
 */
let backlogCollapsed = true;

function toggleBacklogCollapsed(): void {
  backlogCollapsed = !backlogCollapsed;
}

function expandBacklog(): void {
  backlogCollapsed = false;
}

/**
 * Done remembers the choice, unlike Backlog. Backlog's reset-to-collapsed on every launch is a
 * deliberate stance from its own spec — "a backlog, not a work surface" — and there is no
 * equivalent reason to put finished work back on screen for someone who hid it. Defaults to
 * expanded, so nothing changes until the header is actually clicked.
 *
 * Marking a task done does NOT re-expand the section: the user collapsed it on purpose.
 */
const DONE_COLLAPSED_KEY = 'doneCollapsed';

let doneCollapsed = ((): boolean => {
  // localStorage can throw in some contexts; a failed read just means the default.
  try { return localStorage.getItem(DONE_COLLAPSED_KEY) === 'true'; } catch { return false; }
})();

function toggleDoneCollapsed(): void {
  doneCollapsed = !doneCollapsed;
  try { localStorage.setItem(DONE_COLLAPSED_KEY, String(doneCollapsed)); } catch { /* unavailable */ }
}

/**
 * Whether Done lists every completed task instead of the most recent DONE_VISIBLE_LIMIT. Not
 * persisted, unlike doneCollapsed: showing all is a lookup, and a long Done list coming back on
 * every launch would undo the cap's whole purpose.
 */
let doneShowAll = false;

function toggleDoneShowAll(): void {
  doneShowAll = !doneShowAll;
}

/**
 * Sessions whose process is still alive. onExit keeps an exited session in the
 * map so its row can still be closed, so "known" and "running" differ — and
 * only a running session should keep a done task pinned in the Done section.
 */
function runningSessionIds(): Set<string> {
  const running = new Set<string>();
  for (const [id, session] of sessions) {
    if (session.status !== 'done') running.add(id);
  }
  return running;
}

/**
 * Tasks outlive their sessions, so a backlog with nothing running is still
 * state worth writing. Gating the save on sessions alone silently discarded
 * every task that had no session attached.
 */
function hasPersistableState(): boolean {
  return sessions.size > 0 || appState.tasks.size > 0;
}

function sidebarSections(): SidebarSections {
  return TaskLogic.partitionSidebar(appState, liveSessionIds(), runningSessionIds(), { showAllDone: doneShowAll });
}

/** The contextual status button: backlog → doing → done → doing. */
function advanceTaskStatus(task: Task): void {
  const next: TaskStatus = task.status === 'backlog' ? 'doing'
    : task.status === 'doing' ? 'done'
    : 'doing';
  TaskLogic.setTaskStatus(task, next, Date.now());
}

function createTaskFromModal(title: string, status: TaskStatus, fields: TaskFields): Task {
  return TaskLogic.createTask(appState, title, status, Date.now(), fields);
}

function updateTaskFromModal(task: Task, title: string, fields: TaskFields): void {
  TaskLogic.updateTask(task, title, fields);
}

function removeTask(taskId: string): void {
  TaskLogic.deleteTask(appState, taskId);
}

/**
 * Attach a session to a task, moving it off any task it already belongs to. Its conversation, when
 * known, is recorded on the task so the task can reopen it after the session is gone. `branch` is
 * the branch the app prepared for the session; pass it only when the app actually prepared one.
 */
function attachSessionToTask(sessionId: string, taskId: string, branch?: string): void {
  const session = sessions.get(sessionId);
  const conversation: ClaudeSessionRecord | undefined = session?.claudeSessionId
    ? { uuid: session.claudeSessionId, cwd: session.cwd, ...(branch ? { branch } : {}) }
    : undefined;
  TaskLogic.attachSessionToTask(appState, sessionId, taskId, conversation);
}

/**
 * The other task, if any, whose title and ticket key yield the same branch name as this one's.
 * That is the whole of the spec's collision worry — two titles slugifying alike — and it is
 * answerable from the task list alone, so it runs before any git does. The git layer therefore
 * treats an existing branch as this task's to reuse: with no other task claiming the name, a
 * branch already bearing it is either one of this task's own earlier attempts or a leftover
 * from one that failed part-way, and both want reusing rather than a dead end.
 */
function otherTaskWithSameBranch(task: Task, branch: string = TaskLogic.taskBranchName(task)): Task | undefined {
  for (const other of appState.tasks.values()) {
    if (other.id !== task.id && TaskLogic.taskBranchName(other) === branch) return other;
  }
  return undefined;
}

/**
 * Create the task's worktrees on `branch`: taskBranchName, which sanitises the stored ticket key
 * (task.ticketKey must never be read directly for this), or a branch a conversation recorded.
 */
function createTaskWorktreesFor(task: Task, branch: string): Promise<WorktreeResult> {
  return window.api.createWorktrees(task.id, branch, task.repos ?? [], task.worktrees ?? []);
}

/**
 * Remove a task's worktrees (never forced, never deleting the branch). Clears from
 * task.worktrees only the ones that were removed; the failures stay recorded so a later
 * cleanup can still find them. Returns the failures for display.
 */
/**
 * Unlink the task's assembled workspace and forget it.
 *
 * Quiet and unconditional, unlike worktree removal: the workspace holds only symlinks, so there
 * is nothing to confirm and nothing that can be lost. The BRANCHES are deliberately left alone —
 * they live in the user's own checkout and may hold unpushed work, so deleting them is not this
 * app's call, and the branch the user is standing on could not be deleted anyway.
 */
async function releaseTaskWorkspace(task: Task): Promise<string[]> {
  if (!task.workspacePath) return [];
  let leftovers: string[] = [];
  try {
    leftovers = (await window.api.removeWorkspace(task.workspacePath)).leftovers;
  } catch {
    leftovers = [task.workspacePath]; // the directory stays; say so rather than lose the path
  }
  delete task.workspacePath;
  return leftovers;
}

async function removeTaskWorktreesFor(task: Task): Promise<WorktreeRemovalFailure[]> {
  const attempted = [...(task.worktrees ?? [])]; // a snapshot, not the live array
  if (attempted.length === 0) return [];
  let failures: WorktreeRemovalFailure[];
  try {
    failures = await window.api.removeWorktrees(attempted);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    failures = attempted.map(worktree => ({ worktree, reason }));
  }
  const same = (a: TaskWorktree, b: TaskWorktree) => a.repo === b.repo && a.path === b.path && a.branch === b.branch;
  const survivors = attempted.filter(w => failures.some(f => same(f.worktree, w)));
  // Anything added while the call was in flight is not in `attempted`; keep it too.
  const added = (task.worktrees ?? []).filter(w => !attempted.some(a => same(a, w)));
  task.worktrees = [...survivors, ...added];
  if (task.worktrees.length === 0) delete task.worktrees;
  return failures;
}

// --- State persistence ---

function buildSavedState(): string {
  return JSON.stringify(TaskLogic.buildSavedState(sessions, appState));
}

let saveTimeout: number | undefined;
let scheduleSaveImpl: (() => void) | null = null;

function scheduleSave(): void {
  scheduleSaveImpl?.();
}

function initScheduleSave(impl: () => void): void {
  scheduleSaveImpl = impl;
}

async function restoreState(): Promise<boolean> {
  const raw = await window.api.loadState();
  if (!raw) return false;

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return false;
  }

  // Normalises v1 (groups) into v2 (tasks) and tolerates a hand-edited file.
  const saved = TaskLogic.migrateSavedState(parsed, Date.now());

  const idMap = new Map<string, string>();
  await Promise.all(saved.sessions.map(async (savedSession) => {
    // A known conversation is resumed by id. --continue is only the fallback for state saved
    // before ids were recorded: it takes the newest conversation in the directory, so two
    // sessions sharing a directory would both reopen the same one.
    const session = await window.api.createSessionAt(
      savedSession.cwd,
      savedSession.claudeSessionId ? { resume: savedSession.claudeSessionId } : { continue: true },
    );
    if (session) {
      session.name = savedSession.name;
      sessions.set(session.id, session);
      idMap.set(savedSession.id, session.id);
    }
  }));

  const restored = TaskLogic.reconstructFromSaved(saved, idMap);
  appState.tasks = restored.tasks;
  appState.taskCounter = restored.taskCounter;

  return sessions.size > 0;
}

// --- Sidebar width ---

const SIDEBAR_WIDTH_KEY = 'sidebarWidth';
const SIDEBAR_MIN = 160;
const SIDEBAR_MAX = 520;

function applySidebarWidth(px: number): void {
  const clamped = Math.min(SIDEBAR_MAX, Math.max(SIDEBAR_MIN, px));
  document.documentElement.style.setProperty('--sidebar-width', `${clamped}px`);
}

function initSidebarResizer(): void {
  // localStorage can throw in some contexts; a failed read just means the
  // default width from styles.css stands.
  try {
    const saved = localStorage.getItem(SIDEBAR_WIDTH_KEY);
    if (saved) applySidebarWidth(parseInt(saved, 10));
  } catch { /* keep the stylesheet default */ }

  const resizer = document.getElementById('sidebar-resizer');
  if (!resizer) return;

  resizer.addEventListener('mousedown', (e: MouseEvent) => {
    e.preventDefault();
    document.body.classList.add('resizing-sidebar');

    const onMove = (ev: MouseEvent) => applySidebarWidth(ev.clientX);

    const onUp = () => {
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
      document.body.classList.remove('resizing-sidebar');
      try {
        const width = getComputedStyle(document.documentElement)
          .getPropertyValue('--sidebar-width').trim();
        localStorage.setItem(SIDEBAR_WIDTH_KEY, String(parseInt(width, 10)));
      } catch { /* width still applies for this session */ }
    };

    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
  });
}
