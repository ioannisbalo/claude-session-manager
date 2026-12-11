// xterm.js globals loaded via script tags
declare class Terminal {
  cols: number;
  rows: number;
  constructor(options?: Record<string, unknown>);
  loadAddon(addon: unknown): void;
  open(container: HTMLElement): void;
  write(data: string): void;
  clear(): void;
  reset(): void;
  focus(): void;
  dispose(): void;
  onData(callback: (data: string) => void): void;
}

declare namespace FitAddon {
  class FitAddon {
    fit(): void;
  }
}

declare namespace WebLinksAddon {
  class WebLinksAddon {
    constructor(handler?: (event: MouseEvent, url: string) => void);
  }
}

// Preload API exposed via contextBridge
interface SessionInfo {
  id: string;
  name: string;
  cwd: string;
  status: SessionStatus;
  /** Claude Code's conversation id; absent for a session restored with --continue. */
  claudeSessionId?: string;
}

type SessionStatus = 'working' | 'needs-input' | 'idle' | 'done';

interface ElectronAPI {
  createSession(): Promise<SessionInfo | null>;
  killSession(id: string): Promise<void>;
  /** 'refused' when the session's conversation is unknown (restored with --continue). */
  restartSession(id: string): Promise<'restarted' | 'cancelled' | 'refused'>;
  restartAllSessions(): Promise<{ restarted: number; unknown: number; cancelled: boolean }>;
  onSessionRestarted(callback: (id: string) => void): void;
  onRestartAllSessions(callback: () => void): void;
  listSessions(): Promise<SessionInfo[]>;
  getBuffer(id: string): Promise<string>;
  setActiveSession(id: string): void;
  sendInput(id: string, data: string): void;
  resizeSession(id: string, cols: number, rows: number): void;
  onOutput(callback: (id: string, data: string) => void): void;
  onStateChange(callback: (id: string, state: SessionStatus) => void): void;
  onExit(callback: (id: string, code: number) => void): void;
  onNewSession(callback: () => void): void;
  onSwitchSession(callback: (id: string) => void): void;
  onNavSession(callback: (direction: 'next' | 'prev') => void): void;
  openUrl(url: string): Promise<void>;
  pickDirectory(): Promise<string | null>;
  correctState(id: string, correctState: string): Promise<void>;
  getLogPath(): Promise<string>;
  createSessionAt(cwd: string, options?: { continue?: boolean; resume?: string }): Promise<SessionInfo | null>;
  removeWorktrees(worktrees: TaskWorktree[]): Promise<WorktreeRemovalFailure[]>;
  availableConversations(ids: string[]): Promise<string[]>;
  createWorktrees(taskId: string, branch: string, repos: string[], existing: TaskWorktree[]): Promise<WorktreeResult>;
  checkoutBranches(repos: string[], branch: string): Promise<CheckoutResponse>;
  assembleWorkspace(taskId: string, branch: string, repos: string[]): Promise<WorkspaceResponse>;
  removeWorkspace(workspacePath: string): Promise<{ removed: string[]; leftovers: string[] }>;
  saveState(state: string): Promise<void>;
  /** Tells main the restore is done, so inbox tasks can no longer be overwritten by it. */
  inboxReady(): void;
  finishInboxFile(file: string, outcome: 'done' | 'rejected'): Promise<void>;
  onInboxTasks(callback: (messages: Array<{ file: string; raw: unknown }>) => void): void;
  onInboxRejected(callback: (files: string[]) => void): void;
  loadState(): Promise<string | null>;
  getPathForFile(file: File): string;
  onSaveAndQuit(callback: () => Promise<void>): void;
}

interface Window {
  api: ElectronAPI;
}

// --- Task model -----------------------------------------------------------
// These mirror src/app-state-logic.ts, which is bundled to app-state-logic.js
// and loaded as the `TaskLogic` global. The renderer cannot import it (scripts
// load as classic <script> tags), so the shapes are declared here. They are
// types only — the algorithms have exactly one implementation, in that module.

type TaskStatus = 'backlog' | 'doing' | 'done';

type TaskType = 'feature' | 'bug' | 'chore' | 'review' | 'spike';

/** A git worktree a task has checked out, one per repo. */
interface TaskWorktree { repo: string; path: string; branch: string }

type WorktreeResult =
  | { ok: true; worktrees: TaskWorktree[]; warnings: string[] }
  | { ok: false; error: string };

/** A worktree that could not be removed, with git's own explanation. */
interface WorktreeRemovalFailure { worktree: TaskWorktree; reason: string }

/** A repo put on the task's branch in its own checkout. */
interface SwitchedRepo { repo: string; from: string; to: string; created: boolean }

type CheckoutResponse =
  | { ok: true; switched: SwitchedRepo[]; warnings: string[] }
  | { ok: false; error: string };

type WorkspaceResponse =
  | { ok: true; path: string; links: Array<{ repo: string; link: string }> }
  | { ok: false; error: string };

interface TaskFields {
  description?: string;
  type?: TaskType;
  repos?: string[];
  links?: string[];
  ticketKey?: string;
  useWorktree?: boolean;
}

interface Task {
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
  workspacePath?: string;
  claudeSessions?: ClaudeSessionRecord[];
}

interface ClaudeSessionRecord { uuid: string; cwd: string; branch?: string }

interface RestorePlan {
  branch?: string;
  prepared: ClaudeSessionRecord[];
  direct: ClaudeSessionRecord[];
  open: string[];
  otherBranch: ClaudeSessionRecord[];
  missing: ClaudeSessionRecord[];
}

interface AppState {
  tasks: Map<string, Task>;
  taskCounter: number;
}

interface SavedState {
  version: number;
  sessions: Array<{ id: string; name: string; cwd: string; claudeSessionId?: string }>;
  tasks: Task[];
  taskCounter: number;
  layout?: unknown;
}

interface SidebarSections {
  doing: Task[];
  backlog: Task[];
  done: Task[];
  doneHidden: number;
  loose: string[];
}

declare const TaskLogic: {
  createTask(state: AppState, title: string, status: TaskStatus, now: number, fields?: TaskFields): Task;
  updateTask(task: Task, title: string, fields: TaskFields): void;
  deleteTask(state: AppState, taskId: string): void;
  partitionSidebar(
    state: AppState, knownSessionIds: Set<string>, runningSessionIds: Set<string>,
    options?: { showAllDone?: boolean },
  ): SidebarSections;
  DONE_VISIBLE_LIMIT: number;
  SAVED_STATE_VERSION: number;
  getTaskForSession(tasks: Map<string, Task>, sessionId: string): Task | undefined;
  pruneDeadSessions(state: AppState, sessionIds: Set<string>): void;
  getVisibleSessionOrder(state: AppState, sessionIds: Set<string>): string[];
  detachSession(state: AppState, sessionId: string): void;
  attachSessionToTask(
    state: AppState, sessionId: string, taskId: string, conversation?: ClaudeSessionRecord,
  ): void;
  buildSavedState(
    sessions: Map<string, { id: string; name: string; cwd: string; claudeSessionId?: string }>,
    state: AppState,
  ): SavedState;
  reconstructFromSaved(saved: SavedState, idMap: Map<string, string>): AppState;
  setTaskStatus(task: Task, status: TaskStatus, now: number): void;
  taskHoldingRepoInPlace(
    state: AppState, task: Task, runningSessionIds: Set<string>,
  ): { other: Task; repo: string } | undefined;
  migrateSavedState(raw: unknown, now: number): SavedState;
  taskBranchName(task: Pick<Task, 'id' | 'title' | 'ticketKey'>): string;
  planRestore(task: Task, openByConversation: Map<string, string>, available: Set<string>): RestorePlan;
  importInboxTask(state: AppState, raw: unknown, now: number): InboxOutcome;
};

type InboxOutcome =
  | { kind: 'imported'; task: Task }
  | { kind: 'duplicate'; task: Task }
  | { kind: 'invalid' };

// TerminalWrapper is declared in terminal.ts and loaded via script tag before app.ts
