/**
 * Pure logic for sidebar state, task management, and state persistence.
 * No DOM, no window.api, no globals — fully testable.
 */

export type TaskStatus = 'backlog' | 'doing' | 'done';

export type TaskType = 'feature' | 'bug' | 'chore' | 'review' | 'spike';

/** The optional metadata a task can carry. Absent means absent, never empty. */
export interface TaskFields {
  description?: string;
  type?: TaskType;
  repos?: string[];
  links?: string[];
  ticketKey?: string;
  /**
   * Opt in to a second checkout per repo. Absent/false means the task branches the real
   * checkout in place and assembles its workspace from symlinks, which costs seconds instead
   * of a dependency install and an IDE setup per repo. Never inferred — see the 2026-10-28 spec.
   */
  useWorktree?: boolean;
}

/**
 * A Claude conversation a task has held, kept so it can be reopened with `claude --resume`.
 * Unlike sessionIds, which name live PTYs and are pruned when one closes, these outlive their
 * sessions: that is what lets a done task hand its conversations back. `cwd` matters because
 * Claude looks a conversation up by the directory it was started in.
 *
 * `branch` is the branch the app prepared for the session, absent when it prepared none (a task
 * without repos, or a session dragged in from elsewhere). It is recorded rather than re-derived
 * because the branch name — and with it the workspace and worktree paths — comes from the title,
 * so a task renamed after closing would otherwise reopen on a new, empty branch.
 */
export interface ClaudeSessionRecord { uuid: string; cwd: string; branch?: string }

/** A git worktree a task has checked out, one per repo. */
export interface TaskWorktree { repo: string; path: string; branch: string }

export interface Task {
  id: string;
  title: string;
  status: TaskStatus;
  sessionIds: string[];
  collapsed: boolean;
  createdAt: number;
  completedAt?: number;
  description?: string;
  type?: TaskType;
  repos?: string[];
  links?: string[];
  ticketKey?: string;
  worktrees?: TaskWorktree[];
  useWorktree?: boolean;
  /** The assembled symlink workspace, recorded so it can be removed when the task is done. */
  workspacePath?: string;
  /** Every conversation this task has held, oldest first. Absent when there are none. */
  claudeSessions?: ClaudeSessionRecord[];
}

export interface SessionData {
  id: string;
  name: string;
  cwd: string;
  claudeSessionId?: string;
}

type SavedSession = { id: string; name: string; cwd: string; claudeSessionId?: string };

export const SAVED_STATE_VERSION = 2;

export interface SavedState {
  version: number;
  sessions: SavedSession[];
  tasks: Task[];
  taskCounter: number;
}

export interface AppState {
  tasks: Map<string, Task>;
  taskCounter: number;
}

/** How many completed tasks the sidebar shows, most recently closed first. */
export const DONE_VISIBLE_LIMIT = 6;

/**
 * Move a task to a new status. completedAt is the single source of truth for
 * Done's ordering; re-marking an already-done task does not restamp it.
 */
export function setTaskStatus(task: Task, status: TaskStatus, now: number): void {
  if (status === 'done') {
    if (task.status !== 'done') task.completedAt = now;
  } else {
    delete task.completedAt;
  }
  task.status = status;
}

/**
 * Create a task and register it. Tasks are created empty — sessions are
 * attached afterwards, which is what makes a task a todo item rather than a
 * container for sessions that already exist.
 */
export interface SidebarSections {
  doing: Task[];
  backlog: Task[];
  done: Task[];
  /** Completed tasks held back by the cap. Zero when all of them are shown. */
  doneHidden: number;
  /** Live session ids belonging to no task. */
  loose: string[];
}

/** Oldest first, with a stable tie-break — Date.now() collides on quick creates. */
function byCreatedAsc(a: Task, b: Task): number {
  return a.createdAt - b.createdAt || a.id.localeCompare(b.id);
}

/** Most recently closed first. */
function byCompletedDesc(a: Task, b: Task): number {
  return (b.completedAt ?? 0) - (a.completedAt ?? 0) || a.id.localeCompare(b.id);
}

/** Every task, split by status and ordered, with no visibility filtering. */
function orderedTasks(state: AppState): { doing: Task[]; backlog: Task[]; done: Task[] } {
  const doing: Task[] = [];
  const backlog: Task[] = [];
  const done: Task[] = [];

  for (const task of state.tasks.values()) {
    if (task.status === 'doing') doing.push(task);
    else if (task.status === 'backlog') backlog.push(task);
    else done.push(task);
  }

  return {
    doing: doing.sort(byCreatedAsc),
    backlog: backlog.sort(byCreatedAsc),
    done: done.sort(byCompletedDesc),
  };
}

function ownedSessionIds(state: AppState): Set<string> {
  const owned = new Set<string>();
  for (const task of state.tasks.values()) {
    for (const sid of task.sessionIds) owned.add(sid);
  }
  return owned;
}

/**
 * Split state into the four sidebar sections, already ordered. The ordering
 * rules live here rather than in render code so they are testable.
 *
 * Done is capped at DONE_VISIBLE_LIMIT rather than aged out on a clock. Having
 * closed six newer tasks says more about whether an old one still matters than
 * any wall-clock window does: a 24h window hid work finished yesterday evening
 * while keeping a task that happened to close an hour ago, which made the
 * section useless for "what did I just finish".
 *
 * `knownSessionIds` is every session the UI holds, including ones whose process
 * has exited — those still need a row so they can be closed. `runningSessionIds`
 * is the subset still alive, and a done task holding one is shown past the cap:
 * hiding it would strand that session, which belongs to a task and so is never
 * reported as loose either. An exited session is not at risk, so it does not pin.
 *
 * `showAllDone` lifts the cap: the cap keeps the sidebar a work surface, but every closed task
 * must stay reachable — it holds the conversations it can reopen, and possibly worktrees.
 */
export function partitionSidebar(
  state: AppState,
  knownSessionIds: Set<string>,
  runningSessionIds: Set<string>,
  options: { showAllDone?: boolean } = {},
): SidebarSections {
  const { doing, backlog, done } = orderedTasks(state);
  const owned = ownedSessionIds(state);

  const visibleDone = done.filter((task, index) =>
    options.showAllDone
    || index < DONE_VISIBLE_LIMIT
    || task.sessionIds.some(sid => runningSessionIds.has(sid)));

  return {
    doing,
    backlog,
    done: visibleDone,
    doneHidden: done.length - visibleDone.length,
    loose: Array.from(knownSessionIds).filter(sid => !owned.has(sid)),
  };
}

/**
 * The other task currently holding one of `task`'s repos checked out in place, if any.
 *
 * Only an in-place task contends: a worktree task has its own checkout and shares nothing. Only a
 * task with a RUNNING session contends: a branch left behind by a finished session loses nothing
 * when another task switches away from it, because the branch itself still exists.
 *
 * Detection is automatic; the action is not. The caller reports this and stops — it never picks
 * the worktree path on the user's behalf, because that path costs a dependency install and an
 * IDE setup, which is a decision the user makes.
 */
export function taskHoldingRepoInPlace(
  state: AppState,
  task: Task,
  runningSessionIds: Set<string>,
): { other: Task; repo: string } | undefined {
  const wanted = new Set(task.repos ?? []);
  if (wanted.size === 0) return undefined;

  for (const other of state.tasks.values()) {
    if (other.id === task.id || other.status === 'done' || other.useWorktree) continue;
    if (!other.sessionIds.some(sid => runningSessionIds.has(sid))) continue;
    const shared = (other.repos ?? []).find(repo => wanted.has(repo));
    if (shared !== undefined) return { other, repo: shared };
  }
  return undefined;
}

/**
 * Create a task and register it. Tasks are created empty — sessions are
 * attached afterwards, which is what makes a task a todo item rather than a
 * container for sessions that already exist.
 */
export function createTask(
  state: AppState,
  title: string,
  status: TaskStatus,
  now: number,
  fields: TaskFields = {},
): Task {
  state.taskCounter++;
  const trimmed = title.trim();
  const task: Task = {
    id: `task-${state.taskCounter}`,
    title: trimmed === '' ? 'New task' : trimmed,
    status,
    sessionIds: [],
    collapsed: false,
    createdAt: now,
  };
  // Assigned only when supplied, so a bare task carries no empty keys.
  if (fields.description !== undefined) task.description = fields.description;
  if (fields.type !== undefined) task.type = fields.type;
  if (fields.repos !== undefined) task.repos = fields.repos;
  if (fields.links !== undefined) task.links = fields.links;
  if (fields.ticketKey !== undefined) task.ticketKey = fields.ticketKey;
  if (fields.useWorktree) task.useWorktree = true; // false is the default, so it is never stored

  state.tasks.set(task.id, task);
  return task;
}

/** Set when present, delete when cleared — an emptied field leaves no key. */
function applyOptionalField<K extends keyof TaskFields>(
  task: Task,
  key: K,
  value: TaskFields[K],
): void {
  // Task carries every TaskFields member, so the narrowing is safe; TS cannot
  // see through the generic key.
  if (value === undefined) delete task[key];
  else (task as TaskFields)[key] = value;
}

/**
 * Apply an edit to a task in place. Only the title and the optional fields
 * move: status, collapsed, createdAt, completedAt and sessionIds belong to the
 * task's lifecycle, not to the form that edits it.
 */
export function updateTask(task: Task, title: string, fields: TaskFields): void {
  task.title = title;
  applyOptionalField(task, 'description', fields.description);
  applyOptionalField(task, 'type', fields.type);
  applyOptionalField(task, 'repos', fields.repos);
  applyOptionalField(task, 'links', fields.links);
  applyOptionalField(task, 'ticketKey', fields.ticketKey);
  // Absent means absent: storing `false` would be an empty key for the default.
  if (fields.useWorktree) task.useWorktree = true;
  else delete task.useWorktree;
}

/**
 * Delete a task. Its sessions are orphaned, not killed: "loose" means belonging
 * to no task, so dropping the task is all that is required. Killing a session
 * stays an explicit, separate act.
 */
export function deleteTask(state: AppState, taskId: string): void {
  state.tasks.delete(taskId);
}

export function getTaskForSession(tasks: Map<string, Task>, sessionId: string): Task | undefined {
  for (const task of tasks.values()) {
    if (task.sessionIds.includes(sessionId)) return task;
  }
  return undefined;
}

/**
 * Remove dead sessions from tasks. Tasks survive at any size, including zero —
 * a task is durable and exists independently of its sessions.
 */
export function pruneDeadSessions(state: AppState, sessionIds: Set<string>): void {
  for (const task of state.tasks.values()) {
    task.sessionIds = task.sessionIds.filter(id => sessionIds.has(id));
  }
}

/**
 * Session order for Cmd+Arrow navigation: Doing, then Backlog, then Done, then
 * loose. Built from every task rather than from the visible sections — collapse
 * is presentation only, and a done task past its display window still holds
 * sessions that must stay reachable.
 */
export function getVisibleSessionOrder(state: AppState, sessionIds: Set<string>): string[] {
  const { doing, backlog, done } = orderedTasks(state);
  const result: string[] = [];

  for (const task of [...doing, ...backlog, ...done]) {
    for (const sid of task.sessionIds) {
      if (sessionIds.has(sid)) result.push(sid);
    }
  }

  const owned = ownedSessionIds(state);
  for (const sid of sessionIds) {
    if (!owned.has(sid)) result.push(sid);
  }

  return result;
}

/** Remove a session from whatever task holds it. It becomes loose. */
export function detachSession(state: AppState, sessionId: string): void {
  const task = getTaskForSession(state.tasks, sessionId);
  if (task) {
    task.sessionIds = task.sessionIds.filter(id => id !== sessionId);
  }
}

/**
 * Attach a session to a task, moving it off any task it already belongs to. When the session's
 * conversation is known it is recorded on the task too, and moves with the session: a
 * conversation belongs to one task. Detaching does not remove the record — see ClaudeSessionRecord.
 */
export function attachSessionToTask(
  state: AppState,
  sessionId: string,
  taskId: string,
  conversation?: ClaudeSessionRecord,
): void {
  const target = state.tasks.get(taskId);
  if (!target) return;
  if (conversation) recordConversation(state, target, conversation);
  if (target.sessionIds.includes(sessionId)) return;
  detachSession(state, sessionId);
  target.sessionIds.push(sessionId);
}

function recordConversation(state: AppState, target: Task, conversation: ClaudeSessionRecord): void {
  for (const task of state.tasks.values()) {
    if (task === target || !task.claudeSessions) continue;
    task.claudeSessions = task.claudeSessions.filter(c => c.uuid !== conversation.uuid);
    if (task.claudeSessions.length === 0) delete task.claudeSessions;
  }
  const records = target.claudeSessions ?? [];
  if (!records.some(c => c.uuid === conversation.uuid)) records.push({ ...conversation });
  target.claudeSessions = records;
}

/** What reopening a task's conversations will do, decided before anything is touched. */
export interface RestorePlan {
  /** The branch to prepare before resuming `prepared`. Absent when nothing needs preparing. */
  branch?: string;
  /** Resumed after the task's root is rebuilt on `branch`. */
  prepared: ClaudeSessionRecord[];
  /** Resumed where they ran, with nothing prepared: the app never chose their branch. */
  direct: ClaudeSessionRecord[];
  /** Live session ids already holding one of the conversations; switched to, not resumed again. */
  open: string[];
  /** Recorded on an older branch. A checkout holds one branch, so these are left for the user. */
  otherBranch: ClaudeSessionRecord[];
  /** Claude no longer has a transcript for these, so there is nothing to resume. */
  missing: ClaudeSessionRecord[];
}

/**
 * Decide how to reopen a task's recorded conversations.
 *
 * The branch is the newest resumable record's: the task's latest work. A task without repos
 * prepares nothing, whatever its records say — there is no checkout for a branch to apply to.
 *
 * `openByConversation` maps a conversation id to the running session holding it, and
 * `available` is the set of ids that still have a transcript.
 */
export function planRestore(
  task: Task,
  openByConversation: Map<string, string>,
  available: Set<string>,
): RestorePlan {
  const plan: RestorePlan = { prepared: [], direct: [], open: [], otherBranch: [], missing: [] };
  const hasRepos = (task.repos?.length ?? 0) > 0;
  const resumable: ClaudeSessionRecord[] = [];

  for (const record of task.claudeSessions ?? []) {
    const open = openByConversation.get(record.uuid);
    if (open !== undefined) plan.open.push(open);
    else if (!available.has(record.uuid)) plan.missing.push(record);
    else resumable.push(record);
  }

  const branch = hasRepos ? [...resumable].reverse().find(r => r.branch)?.branch : undefined;
  if (branch !== undefined) plan.branch = branch;

  for (const record of resumable) {
    if (!hasRepos || !record.branch) plan.direct.push(record);
    else if (record.branch === branch) plan.prepared.push(record);
    else plan.otherBranch.push(record);
  }
  return plan;
}

/** Git ref-safe slug length; longer titles are cut back to a word boundary. */
const SLUG_MAX_LENGTH = 40;

/**
 * Lowercase, dash-separated, ASCII-only slug of a title. Every result is a legal
 * git ref component: no leading, trailing or doubled dashes, and no characters
 * git refuses. Returns '' when the title has nothing slugifiable.
 */
export function taskSlug(title: string): string {
  const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  if (slug.length <= SLUG_MAX_LENGTH) return slug;

  // Cut at the limit, then back to the last dash so no word is split. A single
  // word longer than the limit has no dash to cut at, so it is hard-cut.
  let cut = slug.slice(0, SLUG_MAX_LENGTH);
  if (slug.charAt(SLUG_MAX_LENGTH) !== '-') {
    const lastDash = cut.lastIndexOf('-');
    if (lastDash > 0) cut = cut.slice(0, lastDash);
  }
  return cut;
}

/**
 * A ticket key made safe for a git ref. Case is preserved, because ticket keys
 * are conventionally uppercase and the branch must still match the ticket.
 * Returns '' when nothing survives, which callers treat as no key.
 */
function sanitiseTicketKey(key: string): string {
  return key.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

/**
 * The branch a task's worktrees check out: `<ticketKey>-<slug>`, or the slug
 * alone without a ticket key. A title that slugifies to nothing falls back to
 * the task id, so the branch is never empty. The key is sanitised too, so the
 * result is a legal git ref whatever the user typed.
 */
export function taskBranchName(task: Pick<Task, 'id' | 'title' | 'ticketKey'>): string {
  const slug = taskSlug(task.title) || task.id;
  const key = sanitiseTicketKey(task.ticketKey ?? '');
  return key ? `${key}-${slug}` : slug;
}

/**
 * Build a serializable saved state from live data.
 */
export function buildSavedState(sessions: Map<string, SessionData>, state: AppState): SavedState {
  const savedSessions = Array.from(sessions.entries()).map(([id, s]): SavedSession => (
    s.claudeSessionId
      ? { id, name: s.name, cwd: s.cwd, claudeSessionId: s.claudeSessionId }
      : { id, name: s.name, cwd: s.cwd }
  ));
  return {
    version: SAVED_STATE_VERSION,
    sessions: savedSessions,
    tasks: Array.from(state.tasks.values()),
    taskCounter: state.taskCounter,
  };
}

/**
 * Reconstruct tasks from saved state using an old→new session ID mapping.
 * Sidebar position is derived from status, so there is no order to rebuild.
 */
export function reconstructFromSaved(
  saved: SavedState,
  idMap: Map<string, string>,
): AppState {
  const tasks = new Map<string, Task>();

  for (const savedTask of saved.tasks) {
    const remappedIds = savedTask.sessionIds
      .map(id => idMap.get(id))
      .filter((id): id is string => id !== undefined);
    tasks.set(savedTask.id, { ...savedTask, sessionIds: remappedIds });
  }

  return { tasks, taskCounter: saved.taskCounter };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function asRecords(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter(isRecord) : [];
}

function toSession(raw: Record<string, unknown>): SavedSession | null {
  const { id, name, cwd, claudeSessionId } = raw;
  if (typeof id !== 'string' || typeof name !== 'string' || typeof cwd !== 'string') return null;
  // A bad id costs only the resume: the session still restores, the old way.
  return typeof claudeSessionId === 'string' && claudeSessionId !== ''
    ? { id, name, cwd, claudeSessionId }
    : { id, name, cwd };
}

function toConversation(raw: Record<string, unknown>): ClaudeSessionRecord | null {
  const { uuid, cwd, branch } = raw;
  if (typeof uuid !== 'string' || typeof cwd !== 'string' || uuid === '' || cwd === '') return null;
  return typeof branch === 'string' && branch !== '' ? { uuid, cwd, branch } : { uuid, cwd };
}

/**
 * Build a well-formed Task from whatever the state file actually contained.
 * Every field is defaulted, because the only thing a saved file guarantees is
 * that it parsed as JSON — and reconstructFromSaved dereferences sessionIds.
 */
const TASK_TYPES: readonly string[] = ['feature', 'bug', 'chore', 'review', 'spike'];

function isTaskType(value: unknown): value is TaskType {
  return typeof value === 'string' && TASK_TYPES.includes(value);
}

/**
 * All three fields must be non-empty: a record missing any of them can never be removed, and
 * an unremovable record makes the task permanently un-completable. Dropping it is the recovery.
 */
function toWorktree(raw: Record<string, unknown>): TaskWorktree | null {
  const { repo, path, branch } = raw;
  if (typeof repo !== 'string' || typeof path !== 'string' || typeof branch !== 'string') return null;
  if (repo === '' || path === '' || branch === '') return null;
  return { repo, path, branch };
}

function toTask(raw: Record<string, unknown>, title: unknown, now: number): Task | null {
  const id = raw.id;
  if (typeof id !== 'string' || id === '') return null;

  const status = raw.status;
  const task: Task = {
    id,
    title: typeof title === 'string' ? title : id,
    status: status === 'backlog' || status === 'doing' || status === 'done' ? status : 'doing',
    sessionIds: Array.isArray(raw.sessionIds)
      ? raw.sessionIds.filter((sid): sid is string => typeof sid === 'string')
      : [],
    collapsed: raw.collapsed === true,
    createdAt: typeof raw.createdAt === 'number' ? raw.createdAt : now,
  };
  if (typeof raw.completedAt === 'number') task.completedAt = raw.completedAt;
  if (typeof raw.description === 'string') task.description = raw.description;
  if (isTaskType(raw.type)) task.type = raw.type;
  if (Array.isArray(raw.repos)) task.repos = raw.repos.filter((r): r is string => typeof r === 'string');
  if (Array.isArray(raw.links)) task.links = raw.links.filter((l): l is string => typeof l === 'string');
  // Empty string is treated as absent, so a file cannot smuggle in an empty key.
  if (typeof raw.ticketKey === 'string' && raw.ticketKey !== '') task.ticketKey = raw.ticketKey;
  const worktrees = asRecords(raw.worktrees).map(toWorktree).filter(notNull);
  if (worktrees.length > 0) task.worktrees = worktrees;
  // A task saved before the flag existed, but holding worktrees, IS a worktree task. Without
  // this it would silently take the in-place path on its next session, switching the branch of
  // the real checkout and orphaning the worktrees it already has.
  if (raw.useWorktree === true || worktrees.length > 0) task.useWorktree = true;
  if (typeof raw.workspacePath === 'string' && raw.workspacePath !== '') {
    task.workspacePath = raw.workspacePath;
  }
  const conversations = asRecords(raw.claudeSessions).map(toConversation).filter(notNull);
  if (conversations.length > 0) task.claudeSessions = conversations;
  return task;
}

function notNull<T>(value: T | null): value is T {
  return value !== null;
}

/**
 * Bring a saved state file up to the current version. Tolerates malformed and
 * hand-edited files by dropping what it cannot understand rather than throwing —
 * a corrupt state file should cost the sidebar layout, not the app's startup.
 *
 * v1 is detected positively (it has `groups` and no `tasks`) rather than by
 * `version !== 2`. Deciding by the version number would treat a hand-edited file
 * whose `version` key was dropped or mistyped as v1 and silently discard every
 * task in it — the exact data loss the durable-task model exists to prevent.
 */
export function migrateSavedState(raw: unknown, now: number): SavedState {
  if (!isRecord(raw)) {
    return { version: SAVED_STATE_VERSION, sessions: [], tasks: [], taskCounter: 0 };
  }

  const isV1 = Array.isArray(raw.groups) && !Array.isArray(raw.tasks);

  const tasks = isV1
    ? asRecords(raw.groups).map(group => toTask(group, group.name, now)).filter(notNull)
    : asRecords(raw.tasks).map(task => toTask(task, task.title, now)).filter(notNull);

  const counter = isV1 ? raw.groupCounter : raw.taskCounter;

  return {
    version: SAVED_STATE_VERSION,
    sessions: asRecords(raw.sessions).map(toSession).filter(notNull),
    tasks,
    taskCounter: typeof counter === 'number' ? counter : 0,
  };
}

/** What became of one inbox message. `duplicate` names the task that already holds its ticket. */
export type InboxOutcome =
  | { kind: 'imported'; task: Task }
  | { kind: 'duplicate'; task: Task }
  | { kind: 'invalid' };

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];

/**
 * Turn an inbox message — a task another tool asked the app to create — into a task.
 *
 * A message describes work, so only the fields createTask takes are read: id, sessions, completion
 * and conversations belong to the app and are never taken from outside. A title is required, and a
 * status must be one a new task can have; anything else optional of the wrong shape is dropped,
 * as migrateSavedState does, rather than costing the whole task.
 *
 * A message whose ticket already has a task is a duplicate, matched case-insensitively: running
 * the sender twice must not create the task twice.
 */
export function importInboxTask(state: AppState, raw: unknown, now: number): InboxOutcome {
  if (!isRecord(raw) || Array.isArray(raw)) return { kind: 'invalid' };

  const { title, status } = raw;
  if (typeof title !== 'string' || title.trim() === '') return { kind: 'invalid' };
  if (status !== undefined && status !== 'backlog' && status !== 'doing') return { kind: 'invalid' };

  const ticketKey = typeof raw.ticketKey === 'string' && raw.ticketKey.trim() !== ''
    ? raw.ticketKey.trim()
    : undefined;
  if (ticketKey !== undefined) {
    const wanted = ticketKey.toLowerCase();
    for (const task of state.tasks.values()) {
      if (task.ticketKey?.toLowerCase() === wanted) return { kind: 'duplicate', task };
    }
  }

  const fields: TaskFields = {};
  if (ticketKey !== undefined) fields.ticketKey = ticketKey;
  if (isTaskType(raw.type)) fields.type = raw.type;
  if (typeof raw.description === 'string' && raw.description !== '') fields.description = raw.description;
  const links = strings(raw.links);
  if (links.length > 0) fields.links = links;
  const repos = strings(raw.repos);
  if (repos.length > 0) fields.repos = repos;

  return { kind: 'imported', task: createTask(state, title, status ?? 'backlog', now, fields) };
}
