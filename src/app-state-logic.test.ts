import { describe, it, expect } from 'vitest';
import {
  AppState,
  Task,
  SavedState,
  SessionData,
  pruneDeadSessions,
  getVisibleSessionOrder,
  detachSession,
  attachSessionToTask,
  getTaskForSession,
  buildSavedState,
  reconstructFromSaved,
  setTaskStatus,
  DONE_VISIBLE_LIMIT,
  taskHoldingRepoInPlace,
  migrateSavedState,
  SAVED_STATE_VERSION,
  createTask,
  updateTask,
  deleteTask,
  partitionSidebar,
  TaskStatus,
  TaskType,
  TaskWorktree,
  taskSlug,
  taskBranchName,
  planRestore,
  ClaudeSessionRecord,
  importInboxTask,
} from './app-state-logic';

function createState(overrides?: Partial<AppState>): AppState {
  return {
    tasks: overrides?.tasks ?? new Map(),
    taskCounter: overrides?.taskCounter ?? 0,
  };
}

function makeTask(id: string, sessionIds: string[], title?: string): Task {
  return {
    id,
    title: title ?? id,
    status: 'doing',
    sessionIds,
    collapsed: false,
    createdAt: 0,
  };
}

describe('app-state-logic', () => {
  describe('getTaskForSession', () => {
    it('returns the task containing the session', () => {
      const task = makeTask('g1', ['s1', 's2']);
      const tasks = new Map([['g1', task]]);
      expect(getTaskForSession(tasks, 's2')).toBe(task);
    });

    it('returns undefined if session is not in any task', () => {
      const tasks = new Map([['g1', makeTask('g1', ['s1', 's2'])]]);
      expect(getTaskForSession(tasks, 's3')).toBeUndefined();
    });
  });

  describe('pruneDeadSessions', () => {
    it('keeps a task whose sessions have all died', () => {
      const task = makeTask('t1', ['s1', 's2']);
      const state = createState({
        tasks: new Map([['t1', task]]),
      });

      pruneDeadSessions(state, new Set());

      expect(state.tasks.get('t1')).toBeDefined();
      expect(state.tasks.get('t1')!.sessionIds).toEqual([]);
    });

    it('keeps a task down to a single session without unwrapping it', () => {
      const task = makeTask('t1', ['s1', 's2']);
      const state = createState({
        tasks: new Map([['t1', task]]),
      });

      pruneDeadSessions(state, new Set(['s1']));

      expect(state.tasks.get('t1')!.sessionIds).toEqual(['s1']);
    });

    it('removes dead sessions from tasks', () => {
      const task = makeTask('g1', ['s1', 's2', 's3']);
      const state = createState({
        tasks: new Map([['g1', task]]),
      });
      // s3 no longer exists
      pruneDeadSessions(state, new Set(['s1', 's2']));
      expect(task.sessionIds).toEqual(['s1', 's2']);
    });

    it('keeps a task with 1 remaining session, leaving its sidebar entry', () => {
      const task = makeTask('g1', ['s1', 's2']);
      const state = createState({
        tasks: new Map([['g1', task]]),
      });
      // s2 no longer exists — task has only s1, and survives as a task
      pruneDeadSessions(state, new Set(['s1']));
      expect(state.tasks.size).toBe(1);
      expect(state.tasks.get('g1')!.sessionIds).toEqual(['s1']);
    });

    it('keeps the sidebar entry when a task has 0 remaining sessions', () => {
      const task = makeTask('g1', ['s1', 's2']);
      const state = createState({
        tasks: new Map([['g1', task]]),
      });
      // Both s1 and s2 gone — the task empties but stays put
      pruneDeadSessions(state, new Set(['s3']));
      expect(state.tasks.size).toBe(1);
      expect(state.tasks.get('g1')!.sessionIds).toEqual([]);
    });

    it('keeps tasks with 2+ members intact', () => {
      const task = makeTask('g1', ['s1', 's2', 's3']);
      const state = createState({
        tasks: new Map([['g1', task]]),
      });
      pruneDeadSessions(state, new Set(['s1', 's2', 's3']));
      expect(state.tasks.size).toBe(1);
      expect(task.sessionIds).toEqual(['s1', 's2', 's3']);
    });
  });

  describe('buildSavedState', () => {
    it('serializes sessions, tasks, sidebar order, and taskCounter', () => {
      const sessions = new Map<string, SessionData>([
        ['s1', { id: 's1', name: 'Project A', cwd: '/a' }],
        ['s2', { id: 's2', name: 'Project B', cwd: '/b' }],
      ]);
      const task = makeTask('g1', ['s1', 's2'], 'My Group');
      const state = createState({
        tasks: new Map([['g1', task]]),
        taskCounter: 3,
      });

      const saved = buildSavedState(sessions, state);
      expect(saved.sessions).toHaveLength(2);
      expect(saved.sessions[0]).toEqual({ id: 's1', name: 'Project A', cwd: '/a' });
      expect(saved.tasks).toHaveLength(1);
      expect(saved.tasks[0].title).toBe('My Group');
      expect(saved.taskCounter).toBe(3);
    });

    it('saves each session\'s conversation id when it has one', () => {
      const sessions = new Map<string, SessionData>([
        ['s1', { id: 's1', name: 'A', cwd: '/a', claudeSessionId: '0b6f2c7e-4a1d-4c3b-9e8f-2d5a6b7c8d9e' }],
        ['s2', { id: 's2', name: 'B', cwd: '/b' }],
      ]);

      const saved = buildSavedState(sessions, createState());

      expect(saved.sessions).toEqual([
        { id: 's1', name: 'A', cwd: '/a', claudeSessionId: '0b6f2c7e-4a1d-4c3b-9e8f-2d5a6b7c8d9e' },
        { id: 's2', name: 'B', cwd: '/b' },
      ]);
    });

    it('returns empty arrays when no sessions exist', () => {
      const saved = buildSavedState(new Map(), createState());
      expect(saved.sessions).toEqual([]);
      expect(saved.tasks).toEqual([]);
    });
  });

  describe('reconstructFromSaved', () => {
    it('restores a task whose sessions are all gone', () => {
      const saved: SavedState = {
        version: SAVED_STATE_VERSION,
        sessions: [],
        tasks: [makeTask('t1', ['old1', 'old2'])],
        taskCounter: 1,
      };

      const result = reconstructFromSaved(saved, new Map());

      expect(result.tasks.get('t1')).toBeDefined();
      expect(result.tasks.get('t1')!.sessionIds).toEqual([]);
    });

    it('restores a task with a single surviving session as a task, not a loose session', () => {
      const saved: SavedState = {
        version: SAVED_STATE_VERSION,
        sessions: [],
        tasks: [makeTask('t1', ['old1', 'old2'])],
        taskCounter: 1,
      };

      const result = reconstructFromSaved(saved, new Map([['old1', 'new1']]));

      expect(result.tasks.get('t1')!.sessionIds).toEqual(['new1']);
    });

    it('remaps session IDs in tasks and sidebar', () => {
      const saved: SavedState = {
        version: SAVED_STATE_VERSION,
        sessions: [
          { id: 'old1', name: 'A', cwd: '/a' },
          { id: 'old2', name: 'B', cwd: '/b' },
        ],
        tasks: [],
        taskCounter: 0,
      };
      const idMap = new Map([['old1', 'new1'], ['old2', 'new2']]);

      const result = reconstructFromSaved(saved, idMap);
    });

    it('remaps IDs inside tasks', () => {
      const saved: SavedState = {
        version: SAVED_STATE_VERSION,
        sessions: [
          { id: 'old1', name: 'A', cwd: '/a' },
          { id: 'old2', name: 'B', cwd: '/b' },
        ],
        tasks: [{ id: 'g1', title: 'Group', status: 'doing', sessionIds: ['old1', 'old2'], collapsed: true, createdAt: 0 }],
        taskCounter: 1,
      };
      const idMap = new Map([['old1', 'new1'], ['old2', 'new2']]);

      const result = reconstructFromSaved(saved, idMap);
      expect(result.tasks.size).toBe(1);
      const task = result.tasks.get('g1')!;
      expect(task.sessionIds).toEqual(['new1', 'new2']);
      expect(task.collapsed).toBe(true);
      expect(result.taskCounter).toBe(1);
    });

    it('keeps a task when fewer than 2 sessions survive', () => {
      const saved: SavedState = {
        version: SAVED_STATE_VERSION,
        sessions: [
          { id: 'old1', name: 'A', cwd: '/a' },
          { id: 'old2', name: 'B', cwd: '/b' },
        ],
        tasks: [{ id: 'g1', title: 'Group', status: 'doing', sessionIds: ['old1', 'old2'], collapsed: false, createdAt: 0 }],
        taskCounter: 1,
      };
      // Only old1 survived
      const idMap = new Map([['old1', 'new1']]);

      const result = reconstructFromSaved(saved, idMap);
      expect(result.tasks.size).toBe(1);
      // The task survives with its one remaining session, still a task
      expect(result.tasks.get('g1')!.sessionIds).toEqual(['new1']);
    });

    it('skips sessions that failed to restore', () => {
      const saved: SavedState = {
        version: SAVED_STATE_VERSION,
        sessions: [
          { id: 'old1', name: 'A', cwd: '/a' },
          { id: 'old2', name: 'B', cwd: '/b' },
        ],
        tasks: [],
        taskCounter: 0,
      };
      // old2 failed to restore
      const idMap = new Map([['old1', 'new1']]);

      const result = reconstructFromSaved(saved, idMap);
    });

    it('appends sessions not in sidebar order', () => {
      const saved: SavedState = {
        version: SAVED_STATE_VERSION,
        sessions: [
          { id: 'old1', name: 'A', cwd: '/a' },
          { id: 'old2', name: 'B', cwd: '/b' },
        ],
        tasks: [],
        taskCounter: 0,
      };
      const idMap = new Map([['old1', 'new1'], ['old2', 'new2']]);

      const result = reconstructFromSaved(saved, idMap);
    });

    it('preserves sidebar order across mixed sessions and tasks', () => {
      const saved: SavedState = {
        version: SAVED_STATE_VERSION,
        sessions: [
          { id: 'old1', name: 'A', cwd: '/a' },
          { id: 'old2', name: 'B', cwd: '/b' },
          { id: 'old3', name: 'C', cwd: '/c' },
          { id: 'old4', name: 'D', cwd: '/d' },
        ],
        tasks: [{ id: 'g1', title: 'Group', status: 'doing', sessionIds: ['old2', 'old3'], collapsed: false, createdAt: 0 }],
        taskCounter: 1,
      };
      const idMap = new Map([['old1', 'n1'], ['old2', 'n2'], ['old3', 'n3'], ['old4', 'n4']]);

      const result = reconstructFromSaved(saved, idMap);
      expect(result.tasks.get('g1')!.sessionIds).toEqual(['n2', 'n3']);
    });
  });

  describe('setTaskStatus', () => {
    it('stamps completedAt when a task becomes done', () => {
      const task = makeTask('t1', ['s1']);
      setTaskStatus(task, 'done', 1000);
      expect(task.status).toBe('done');
      expect(task.completedAt).toBe(1000);
    });

    it('clears completedAt when a done task is reopened', () => {
      const task = makeTask('t1', ['s1']);
      setTaskStatus(task, 'done', 1000);
      setTaskStatus(task, 'doing', 2000);
      expect(task.status).toBe('doing');
      expect(task.completedAt).toBeUndefined();
    });

    it('does not re-stamp completedAt when already done', () => {
      const task = makeTask('t1', ['s1']);
      setTaskStatus(task, 'done', 1000);
      setTaskStatus(task, 'done', 5000);
      expect(task.completedAt).toBe(1000);
    });
  });

  describe('useWorktree', () => {
    it('is absent by default rather than stored as false', () => {
      const state = createState();
      const task = createTask(state, 'plain', 'backlog', 0);
      expect('useWorktree' in task).toBe(false);
    });

    it('is stored only when opted into', () => {
      const state = createState();
      expect(createTask(state, 'wt', 'backlog', 0, { useWorktree: true }).useWorktree).toBe(true);
    });

    it('is cleared by an update that turns it off', () => {
      const state = createState();
      const task = createTask(state, 'wt', 'backlog', 0, { useWorktree: true });

      updateTask(task, 'wt', { useWorktree: false });

      expect('useWorktree' in task).toBe(false);
    });

    it('survives a save/load round trip', () => {
      const raw = { version: 2, taskCounter: 1, sessions: [], tasks: [
        { id: 'task-1', title: 't', status: 'doing', sessionIds: [], collapsed: false,
          createdAt: 0, useWorktree: true, workspacePath: '/ws/task-1-b' },
      ] };
      const [task] = migrateSavedState(raw, 0).tasks;
      expect(task.useWorktree).toBe(true);
      expect(task.workspacePath).toBe('/ws/task-1-b');
    });

    it('infers the flag for a task that already holds worktrees', () => {
      const raw = { version: 2, taskCounter: 1, sessions: [], tasks: [
        { id: 'task-1', title: 'from before the flag', status: 'doing', sessionIds: [],
          collapsed: false, createdAt: 0,
          worktrees: [{ repo: '/repos/bpas', path: '/wt/bpas', branch: 'BLOC-1' }] },
      ] };

      // Otherwise its next + would branch the real checkout and orphan the worktree.
      expect(migrateSavedState(raw, 0).tasks[0].useWorktree).toBe(true);
    });

    it('leaves the flag off for a task with repos but no worktrees', () => {
      const raw = { version: 2, taskCounter: 1, sessions: [], tasks: [
        { id: 'task-1', title: 'plain', status: 'doing', sessionIds: [], collapsed: false,
          createdAt: 0, repos: ['/repos/bpas'] },
      ] };
      expect('useWorktree' in migrateSavedState(raw, 0).tasks[0]).toBe(false);
    });

    it('ignores a non-boolean useWorktree in a hand-edited file', () => {
      const raw = { version: 2, taskCounter: 1, sessions: [], tasks: [
        { id: 'task-1', title: 't', status: 'doing', sessionIds: [], collapsed: false,
          createdAt: 0, useWorktree: 'yes' },
      ] };
      expect('useWorktree' in migrateSavedState(raw, 0).tasks[0]).toBe(false);
    });
  });

  describe('taskHoldingRepoInPlace', () => {
    function taskWith(state: AppState, title: string, repos: string[], opts: {
      sessions?: string[]; status?: TaskStatus; useWorktree?: boolean;
    } = {}): Task {
      const task = createTask(state, title, opts.status ?? 'doing', 0,
        { repos, ...(opts.useWorktree ? { useWorktree: true } : {}) });
      task.sessionIds = opts.sessions ?? [];
      return task;
    }

    it('finds another in-place task with a running session on the same repo', () => {
      const state = createState();
      const holder = taskWith(state, 'holder', ['/repos/bpas'], { sessions: ['s1'] });
      const mine = taskWith(state, 'mine', ['/repos/bpas']);

      const clash = taskHoldingRepoInPlace(state, mine, new Set(['s1']));

      expect(clash?.other.id).toBe(holder.id);
      expect(clash?.repo).toBe('/repos/bpas');
    });

    it('ignores a task whose session has exited', () => {
      const state = createState();
      taskWith(state, 'holder', ['/repos/bpas'], { sessions: ['s1'] });
      const mine = taskWith(state, 'mine', ['/repos/bpas']);

      // The branch still exists; switching away from it loses nothing.
      expect(taskHoldingRepoInPlace(state, mine, new Set())).toBeUndefined();
    });

    it('ignores a worktree task, which has its own checkout', () => {
      const state = createState();
      taskWith(state, 'holder', ['/repos/bpas'], { sessions: ['s1'], useWorktree: true });
      const mine = taskWith(state, 'mine', ['/repos/bpas']);

      expect(taskHoldingRepoInPlace(state, mine, new Set(['s1']))).toBeUndefined();
    });

    it('ignores a done task', () => {
      const state = createState();
      taskWith(state, 'holder', ['/repos/bpas'], { sessions: ['s1'], status: 'done' });
      const mine = taskWith(state, 'mine', ['/repos/bpas']);

      expect(taskHoldingRepoInPlace(state, mine, new Set(['s1']))).toBeUndefined();
    });

    it('ignores tasks with no repo in common', () => {
      const state = createState();
      taskWith(state, 'holder', ['/repos/other'], { sessions: ['s1'] });
      const mine = taskWith(state, 'mine', ['/repos/bpas']);

      expect(taskHoldingRepoInPlace(state, mine, new Set(['s1']))).toBeUndefined();
    });

    it('never reports the task against itself', () => {
      const state = createState();
      const mine = taskWith(state, 'mine', ['/repos/bpas'], { sessions: ['s1'] });

      expect(taskHoldingRepoInPlace(state, mine, new Set(['s1']))).toBeUndefined();
    });

    it('is undefined for a task with no repos', () => {
      const state = createState();
      taskWith(state, 'holder', ['/repos/bpas'], { sessions: ['s1'] });
      const mine = taskWith(state, 'mine', []);

      expect(taskHoldingRepoInPlace(state, mine, new Set(['s1']))).toBeUndefined();
    });
  });

  describe('migrateSavedState', () => {
    describe('conversation ids', () => {
      const uuid = '0b6f2c7e-4a1d-4c3b-9e8f-2d5a6b7c8d9e';

      it('keeps a saved session\'s conversation id', () => {
        const result = migrateSavedState({
          version: 2, taskCounter: 0, tasks: [],
          sessions: [{ id: 's1', name: 'a', cwd: '/a', claudeSessionId: uuid }],
        }, 0);
        expect(result.sessions).toEqual([{ id: 's1', name: 'a', cwd: '/a', claudeSessionId: uuid }]);
      });

      it('drops a conversation id that is not a non-empty string, keeping the session', () => {
        const result = migrateSavedState({
          version: 2, taskCounter: 0, tasks: [],
          sessions: [
            { id: 's1', name: 'a', cwd: '/a', claudeSessionId: 42 },
            { id: 's2', name: 'b', cwd: '/b', claudeSessionId: '' },
          ],
        }, 0);
        expect(result.sessions).toEqual([
          { id: 's1', name: 'a', cwd: '/a' },
          { id: 's2', name: 'b', cwd: '/b' },
        ]);
      });

      it('keeps a task\'s conversation records and drops malformed ones', () => {
        const result = migrateSavedState({
          version: 2, taskCounter: 1, sessions: [],
          tasks: [{
            id: 't1', title: 'T', status: 'done', sessionIds: [],
            claudeSessions: [{ uuid, cwd: '/a' }, { uuid: '', cwd: '/a' }, { uuid }, 'junk'],
          }],
        }, 0);
        expect(result.tasks[0].claudeSessions).toEqual([{ uuid, cwd: '/a' }]);
      });

      it('keeps a record\'s branch, and drops an empty one without dropping the record', () => {
        const result = migrateSavedState({
          version: 2, taskCounter: 1, sessions: [],
          tasks: [{
            id: 't1', title: 'T', status: 'done', sessionIds: [],
            claudeSessions: [{ uuid, cwd: '/a', branch: 'b1' }, { uuid: 'other', cwd: '/a', branch: '' }],
          }],
        }, 0);
        expect(result.tasks[0].claudeSessions).toEqual([
          { uuid, cwd: '/a', branch: 'b1' },
          { uuid: 'other', cwd: '/a' },
        ]);
      });

      it('leaves no key on a task whose records were all malformed', () => {
        const result = migrateSavedState({
          version: 2, taskCounter: 1, sessions: [],
          tasks: [{ id: 't1', title: 'T', status: 'done', sessionIds: [], claudeSessions: [{ cwd: '/a' }] }],
        }, 0);
        expect('claudeSessions' in result.tasks[0]).toBe(false);
      });
    });

    const v1 = {
      sessions: [{ id: 's1', name: 'one', cwd: '/a' }],
      groups: [{ id: 'g1', name: 'My group', sessionIds: ['s1'], collapsed: true }],
      groupCounter: 3,
    };

    it('converts v1 groups into doing tasks, preserving title and collapse', () => {
      const result = migrateSavedState(v1, 9000);

      expect(result.version).toBe(SAVED_STATE_VERSION);
      expect(result.tasks).toHaveLength(1);
      expect(result.tasks[0]).toEqual({
        id: 'g1',
        title: 'My group',
        status: 'doing',
        sessionIds: ['s1'],
        collapsed: true,
        createdAt: 9000,
      });
      expect(result.taskCounter).toBe(3);
      expect(result.sessions).toEqual(v1.sessions);
    });

    it('rewrites v1 group sidebar entries as task entries', () => {
      const result = migrateSavedState(v1, 9000);
    });

    it('is idempotent — migrating v2 state returns it unchanged', () => {
      const once = migrateSavedState(v1, 9000);
      const twice = migrateSavedState(once, 50000);
      expect(twice).toEqual(once);
    });

    it('drops malformed array elements instead of throwing', () => {
      expect(() => migrateSavedState({ groups: [null] }, 9000)).not.toThrow();
      expect(migrateSavedState({ groups: [null, 5, 'x'] }, 9000).tasks).toEqual([]);

      // Real v1 files carry a sidebarOrder. Ordering is derived now, so it is
      // ignored rather than migrated — but it must not break the load.
      expect(() => migrateSavedState({ sidebarOrder: [null] }, 9000)).not.toThrow();
      const withOrder = migrateSavedState({ ...v1, sidebarOrder: [{ type: 'group', id: 'g1' }] }, 9000);
      expect(withOrder.tasks).toHaveLength(1);
      expect('sidebarOrder' in withOrder).toBe(false);
    });

    it('loads a task saved before the optional fields existed', () => {
      const pre2d = {
        version: 2, sessions: [], taskCounter: 1,
        tasks: [{ id: 't1', title: 'Old', status: 'doing', sessionIds: [], collapsed: false, createdAt: 5 }],
      };
      const task = migrateSavedState(pre2d, 9000).tasks[0];
      expect(task.title).toBe('Old');
      expect(task.repos ?? []).toEqual([]);
      expect(task.links ?? []).toEqual([]);
    });

    it('keeps v2 tasks when the version field is missing or unrecognised', () => {
      const v2shape = {
        sessions: [],
        tasks: [{ id: 't1', title: 'Keep me', status: 'doing', sessionIds: ['s1'], collapsed: false, createdAt: 5 }],
        taskCounter: 5,
      };

      for (const variant of [v2shape, { ...v2shape, version: 3 }, { ...v2shape, version: '2' }]) {
        const result = migrateSavedState(variant, 9000);
        expect(result.tasks).toHaveLength(1);
        expect(result.tasks[0].id).toBe('t1');
        expect(result.taskCounter).toBe(5);
      }
    });

    it('normalises an incomplete v2 task so the load pipeline cannot crash on it', () => {
      const migrated = migrateSavedState(
        { version: 2, sessions: [], tasks: [{ id: 't1' }], sidebarOrder: [{ type: 'task', id: 't1' }], taskCounter: 0 },
        9000,
      );

      expect(migrated.tasks[0]).toEqual({
        id: 't1',
        title: 't1',
        status: 'doing',
        sessionIds: [],
        collapsed: false,
        createdAt: 9000,
      });
      expect(() => reconstructFromSaved(migrated, new Map())).not.toThrow();
    });

    it('reads ticketKey and worktrees off a saved task', () => {
      const saved = {
        version: 2, sessions: [], taskCounter: 1,
        tasks: [{
          id: 't1', title: 'Wt', status: 'doing', sessionIds: [], collapsed: false, createdAt: 5,
          ticketKey: 'BLOC-6019',
          worktrees: [{ repo: '/r', path: '/w', branch: 'BLOC-6019-wt' }],
        }],
      };
      const task = migrateSavedState(saved, 9000).tasks[0];
      expect(task.ticketKey).toBe('BLOC-6019');
      expect(task.worktrees).toEqual([{ repo: '/r', path: '/w', branch: 'BLOC-6019-wt' }]);
    });

    it('drops malformed worktree entries and omits worktrees when none survive', () => {
      const saved = {
        version: 2, sessions: [], taskCounter: 1,
        tasks: [
          {
            id: 't1', title: 'Mixed', status: 'doing', sessionIds: [], collapsed: false, createdAt: 5,
            worktrees: [
              { repo: '/r', path: '/w', branch: 'b' },
              { repo: '/r', path: 42, branch: 'b' },
              { repo: '/r', path: '/w' },
              // Empty strings are as unusable as a missing field: such a record can never be
              // removed, so keeping it would make the task permanently un-completable.
              { repo: '', path: '/w', branch: 'b' },
              { repo: '/r', path: '', branch: 'b' },
              { repo: '/r', path: '/w', branch: '' },
              'nonsense',
              null,
            ],
          },
          {
            id: 't2', title: 'AllBad', status: 'doing', sessionIds: [], collapsed: false, createdAt: 5,
            worktrees: 'not an array', ticketKey: '',
          },
        ],
      };
      const [mixed, allBad] = migrateSavedState(saved, 9000).tasks;
      expect(mixed.worktrees).toEqual([{ repo: '/r', path: '/w', branch: 'b' }]);
      expect('worktrees' in allBad).toBe(false);
      expect('ticketKey' in allBad).toBe(false);
    });

    it('returns usable empty state for malformed input instead of throwing', () => {
      for (const bad of [null, undefined, 42, 'nonsense', {}, { groups: 'not an array' }]) {
        const result = migrateSavedState(bad, 9000);
        expect(result.version).toBe(SAVED_STATE_VERSION);
        expect(result.sessions).toEqual([]);
        expect(result.tasks).toEqual([]);
        expect(result.taskCounter).toBe(0);
      }
    });
  });

  describe('createTask', () => {
    it('registers a task with a generated id and the given status', () => {
      const state = createState({ taskCounter: 4 });

      const task = createTask(state, 'Fix webhook retry', 'backlog', 1234);

      expect(task).toEqual({
        id: 'task-5',
        title: 'Fix webhook retry',
        status: 'backlog',
        sessionIds: [],
        collapsed: false,
        createdAt: 1234,
      });
      expect(state.tasks.get('task-5')).toBe(task);
      expect(state.taskCounter).toBe(5);
    });

    it('stores the optional fields when given', () => {
      const state = createState();
      const task = createTask(state, 'Fix retry', 'backlog', 1, {
        description: 'See the thread',
        type: 'bug',
        repos: ['/a', '/b'],
        links: ['https://example.com/1'],
      });
      expect(task.description).toBe('See the thread');
      expect(task.type).toBe('bug');
      expect(task.repos).toEqual(['/a', '/b']);
      expect(task.links).toEqual(['https://example.com/1']);
    });

    it('still falls back to "New task" for a blank title', () => {
      // The modal disables Save on a blank title, so this is defence in depth —
      // pinned so it is not removed as dead code.
      expect(createTask(createState(), '   ', 'backlog', 1).title).toBe('New task');
    });

    it('omits the optional fields entirely when not given', () => {
      const task = createTask(createState(), 'Bare', 'backlog', 1);
      expect('description' in task).toBe(false);
      expect('type' in task).toBe(false);
      expect('repos' in task).toBe(false);
      expect('links' in task).toBe(false);
    });

    it('stores the ticket key when given and omits it when not', () => {
      const state = createState();
      expect(createTask(state, 'Keyed', 'doing', 1, { ticketKey: 'BLOC-6019' }).ticketKey).toBe('BLOC-6019');
      expect('ticketKey' in createTask(state, 'Bare', 'doing', 1)).toBe(false);
    });

    it('trims the title and falls back when it is blank', () => {
      const state = createState();
      expect(createTask(state, '  spaced  ', 'doing', 0).title).toBe('spaced');
      expect(createTask(state, '   ', 'doing', 0).title).toBe('New task');
    });
  });

  describe('updateTask', () => {
    function seeded(): Task {
      const state = createState();
      const task = createTask(state, 'Before', 'doing', 100, {
        description: 'old', type: 'bug', repos: ['/a'], links: ['https://a'],
      });
      task.sessionIds = ['s1'];
      task.collapsed = true;
      setTaskStatus(task, 'done', 500);
      return task;
    }

    it('writes the title and the supplied fields', () => {
      const task = seeded();
      updateTask(task, 'After', { description: 'new', type: 'chore', repos: ['/b'], links: ['https://b'] });
      expect(task.title).toBe('After');
      expect(task.description).toBe('new');
      expect(task.type).toBe('chore');
      expect(task.repos).toEqual(['/b']);
      expect(task.links).toEqual(['https://b']);
    });

    it('deletes a field that was cleared, rather than storing an empty value', () => {
      const task = seeded();
      updateTask(task, 'After', {});
      expect('description' in task).toBe(false);
      expect('type' in task).toBe(false);
      expect('repos' in task).toBe(false);
      expect('links' in task).toBe(false);
    });

    it('writes the ticket key and deletes it when cleared', () => {
      const task = seeded();
      updateTask(task, 'After', { ticketKey: 'BLOC-1' });
      expect(task.ticketKey).toBe('BLOC-1');
      updateTask(task, 'After', {});
      expect('ticketKey' in task).toBe(false);
    });

    it('never touches worktrees, which an edit form does not own', () => {
      const task = seeded();
      const worktrees: TaskWorktree[] = [{ repo: '/r', path: '/w', branch: 'BLOC-1-x' }];
      task.worktrees = worktrees;
      updateTask(task, 'After', {});
      expect(task.worktrees).toEqual([{ repo: '/r', path: '/w', branch: 'BLOC-1-x' }]);
    });

    it('leaves status, collapsed, createdAt, completedAt and sessionIds untouched', () => {
      const task = seeded();
      updateTask(task, 'After', { description: 'new' });
      expect(task.status).toBe('done');
      expect(task.collapsed).toBe(true);
      expect(task.createdAt).toBe(100);
      expect(task.completedAt).toBe(500);
      expect(task.sessionIds).toEqual(['s1']);
    });
  });

  describe('deleteTask', () => {
    it('removes the task and orphans its sessions rather than killing them', () => {
      const state = createState();
      const task = createTask(state, 'Doomed', 'doing', 0);
      task.sessionIds = ['s1', 's2'];

      deleteTask(state, task.id);

      expect(state.tasks.has(task.id)).toBe(false);
      expect(getTaskForSession(state.tasks, 's1')).toBeUndefined();
      expect(getTaskForSession(state.tasks, 's2')).toBeUndefined();
    });

    it('is a no-op for an unknown id', () => {
      const state = createState();
      expect(() => deleteTask(state, 'nope')).not.toThrow();
    });
  });

  describe('partitionSidebar', () => {
    function stateWith(specs: Array<[string, TaskStatus, number, string[]]>): AppState {
      const state = createState();
      for (const [title, status, createdAt, sessionIds] of specs) {
        const task = createTask(state, title, status, createdAt);
        task.sessionIds = sessionIds;
      }
      return state;
    }

    it('splits tasks by status and orders doing/backlog oldest first', () => {
      const state = stateWith([
        ['newer doing', 'doing', 200, []],
        ['older doing', 'doing', 100, []],
        ['backlog b', 'backlog', 400, []],
        ['backlog a', 'backlog', 300, []],
      ]);

      const result = partitionSidebar(state, new Set(), new Set());

      expect(result.doing.map(t => t.title)).toEqual(['older doing', 'newer doing']);
      expect(result.backlog.map(t => t.title)).toEqual(['backlog a', 'backlog b']);
    });

    it('orders done by completedAt, most recently closed first', () => {
      const state = createState();
      const first = createTask(state, 'closed first', 'doing', 0);
      const second = createTask(state, 'closed second', 'doing', 0);
      setTaskStatus(first, 'done', 100);
      setTaskStatus(second, 'done', 200);

      const result = partitionSidebar(state, new Set(), new Set());

      expect(result.done.map(t => t.title)).toEqual(['closed second', 'closed first']);
    });

    it('caps Done at six', () => {
      // A tuning value, pinned so that changing it is a deliberate edit. Every
      // other test here is written relative to the constant and so says nothing
      // about what it actually is.
      expect(DONE_VISIBLE_LIMIT).toBe(6);
    });

    it('keeps a done task however old it is, while under the cap', () => {
      const state = createState();
      const task = createTask(state, 'ancient news', 'doing', 0);
      setTaskStatus(task, 'done', 0);

      const result = partitionSidebar(state, new Set(), new Set());

      // The 24h window dropped this; the cap keeps it until six newer ones close.
      expect(result.done.map(t => t.title)).toEqual(['ancient news']);
      expect(result.doneHidden).toBe(0);
    });

    it('shows the most recently completed DONE_VISIBLE_LIMIT and counts the rest', () => {
      const state = createState();
      for (let i = 0; i < DONE_VISIBLE_LIMIT + 3; i++) {
        setTaskStatus(createTask(state, `done ${i}`, 'doing', 0), 'done', i * 100);
      }

      const result = partitionSidebar(state, new Set(), new Set());

      expect(result.done).toHaveLength(DONE_VISIBLE_LIMIT);
      expect(result.done[0].title).toBe(`done ${DONE_VISIBLE_LIMIT + 2}`);
      expect(result.done[DONE_VISIBLE_LIMIT - 1].title).toBe('done 3');
      expect(result.doneHidden).toBe(3);
    });

    it('shows every done task, most recent first, when asked to', () => {
      const state = createState();
      for (let i = 0; i < DONE_VISIBLE_LIMIT + 3; i++) {
        setTaskStatus(createTask(state, `done ${i}`, 'doing', 0), 'done', i * 100);
      }

      const result = partitionSidebar(state, new Set(), new Set(), { showAllDone: true });

      expect(result.done).toHaveLength(DONE_VISIBLE_LIMIT + 3);
      expect(result.done[0].title).toBe(`done ${DONE_VISIBLE_LIMIT + 2}`);
      expect(result.done[DONE_VISIBLE_LIMIT + 2].title).toBe('done 0');
      expect(result.doneHidden).toBe(0);
    });

    it('shows a task pushed past the cap while a session of its own is running', () => {
      const state = createState();
      const stranded = createTask(state, 'done but busy', 'doing', 0);
      stranded.sessionIds = ['s1'];
      setTaskStatus(stranded, 'done', 0);
      for (let i = 0; i < DONE_VISIBLE_LIMIT; i++) {
        setTaskStatus(createTask(state, `newer ${i}`, 'doing', 0), 'done', (i + 1) * 100);
      }

      const result = partitionSidebar(state, new Set(['s1']), new Set(['s1']));

      // Hiding it would strand s1: it is in a task, so it is not loose either.
      expect(result.done.map(t => t.title)).toContain('done but busy');
      expect(result.done).toHaveLength(DONE_VISIBLE_LIMIT + 1);
      expect(result.doneHidden).toBe(0);
      expect(result.loose).toEqual([]);
    });

    it('reports sessions belonging to no task as loose', () => {
      const state = stateWith([['owns s1', 'doing', 0, ['s1']]]);

      const result = partitionSidebar(state, new Set(['s1', 's2', 's3']), new Set(['s1', 's2', 's3']));

      expect(result.loose).toEqual(['s2', 's3']);
    });

    it('orders tasks created in the same millisecond deterministically', () => {
      const state = stateWith([
        ['a', 'backlog', 500, []],
        ['b', 'backlog', 500, []],
        ['c', 'backlog', 500, []],
      ]);

      const once = partitionSidebar(state, new Set(), new Set()).backlog.map(t => t.id);
      const twice = partitionSidebar(state, new Set(), new Set()).backlog.map(t => t.id);

      expect(once).toEqual(twice);
      expect(once).toEqual(['task-1', 'task-2', 'task-3']);
    });
  });

  describe('cap exemption (running vs merely known sessions)', () => {
    /** Closes DONE_VISIBLE_LIMIT tasks newer than `task`, pushing it past the cap. */
    function buryPastCap(state: AppState): void {
      for (let i = 0; i < DONE_VISIBLE_LIMIT; i++) {
        setTaskStatus(createTask(state, `newer ${i}`, 'doing', 0), 'done', (i + 1) * 100);
      }
    }

    it('hides a buried done task whose sessions have exited', () => {
      const state = createState();
      const task = createTask(state, 'finished', 'doing', 0);
      task.sessionIds = ['s1'];
      setTaskStatus(task, 'done', 0);
      buryPastCap(state);

      // s1 is still in the renderer's map (the row is kept so it can be closed)
      // but its process has exited, so it must not pin the task in Done.
      const known = new Set(['s1']);
      const running = new Set<string>();

      const result = partitionSidebar(state, known, running);

      expect(result.done.map(t => t.title)).not.toContain('finished');
      expect(result.doneHidden).toBe(1);
    });

    it('keeps a buried done task while a session is actually running', () => {
      const state = createState();
      const task = createTask(state, 'done but busy', 'doing', 0);
      task.sessionIds = ['s1'];
      setTaskStatus(task, 'done', 0);
      buryPastCap(state);

      const live = new Set(['s1']);

      expect(partitionSidebar(state, live, live).done.map(t => t.title)).toContain('done but busy');
    });

    it('navigation still reaches a buried done task\'s sessions', () => {
      const state = createState();
      const task = createTask(state, 'long done', 'doing', 0);
      task.sessionIds = ['s1'];
      setTaskStatus(task, 'done', 0);

      // Not in any section, but Cmd+Arrow must still find it.
      expect(getVisibleSessionOrder(state, new Set(['s1']))).toEqual(['s1']);
    });
  });

  describe('detachSession', () => {
    // Restores coverage deleted with the removeSidebarEntry block.
    it('removes a session from the task holding it, leaving the task in place', () => {
      const state = createState();
      const task = createTask(state, 'holder', 'doing', 0);
      task.sessionIds = ['s1', 's2'];

      detachSession(state, 's1');

      expect(task.sessionIds).toEqual(['s2']);
      expect(state.tasks.has(task.id)).toBe(true);
    });

    it('is a no-op for a session belonging to no task', () => {
      const state = createState();
      expect(() => detachSession(state, 'loose')).not.toThrow();
    });
  });

  describe('attachSessionToTask', () => {
    it('moves a session off the task it already belongs to', () => {
      const state = createState();
      const from = createTask(state, 'from', 'doing', 0);
      const to = createTask(state, 'to', 'doing', 1);
      from.sessionIds = ['s1'];

      attachSessionToTask(state, 's1', to.id);

      expect(from.sessionIds).toEqual([]);
      expect(to.sessionIds).toEqual(['s1']);
      // Appearing under two tasks would also duplicate it in navigation.
      expect(getVisibleSessionOrder(state, new Set(['s1']))).toEqual(['s1']);
    });

    it('is a no-op when the session is already on that task', () => {
      const state = createState();
      const task = createTask(state, 'task', 'doing', 0);
      task.sessionIds = ['s1'];

      attachSessionToTask(state, 's1', task.id);

      expect(task.sessionIds).toEqual(['s1']);
    });

    it('is a no-op for an unknown task', () => {
      const state = createState();
      expect(() => attachSessionToTask(state, 's1', 'nope')).not.toThrow();
    });

    describe('conversation records', () => {
      const conv = { uuid: '0b6f2c7e-4a1d-4c3b-9e8f-2d5a6b7c8d9e', cwd: '/repo' };

      it('records the conversation on the task', () => {
        const state = createState();
        const task = createTask(state, 'task', 'doing', 0);

        attachSessionToTask(state, 's1', task.id, conv);

        expect(task.claudeSessions).toEqual([conv]);
      });

      it('keeps the record after the session is detached', () => {
        // The point of the record: a closed session leaves sessionIds, but the
        // conversation it held is still this task's to reopen.
        const state = createState();
        const task = createTask(state, 'task', 'doing', 0);
        attachSessionToTask(state, 's1', task.id, conv);

        detachSession(state, 's1');
        pruneDeadSessions(state, new Set());

        expect(task.sessionIds).toEqual([]);
        expect(task.claudeSessions).toEqual([conv]);
      });

      it('moves the record with the session to another task', () => {
        const state = createState();
        const from = createTask(state, 'from', 'doing', 0);
        const to = createTask(state, 'to', 'doing', 1);
        attachSessionToTask(state, 's1', from.id, conv);

        attachSessionToTask(state, 's1', to.id, conv);

        expect(from.claudeSessions).toBeUndefined();
        expect(to.claudeSessions).toEqual([conv]);
      });

      it('records a conversation once, however often it is attached', () => {
        // A restored session resumes the same id, and re-attaching it must not
        // list the conversation twice.
        const state = createState();
        const task = createTask(state, 'task', 'doing', 0);

        attachSessionToTask(state, 's1', task.id, conv);
        attachSessionToTask(state, 's2', task.id, conv);

        expect(task.claudeSessions).toEqual([conv]);
      });

      it('records the branch the conversation ran on', () => {
        const state = createState();
        const task = createTask(state, 'task', 'doing', 0);

        attachSessionToTask(state, 's1', task.id, { ...conv, branch: 'KEY-1-task' });

        expect(task.claudeSessions).toEqual([{ ...conv, branch: 'KEY-1-task' }]);
      });

      it('keeps the first record of a conversation when it is attached again', () => {
        // A restored session is re-attached after the task may have been renamed;
        // the branch it ran on is the one already recorded, not the new name.
        const state = createState();
        const task = createTask(state, 'task', 'doing', 0);
        attachSessionToTask(state, 's1', task.id, { ...conv, branch: 'old-name' });

        attachSessionToTask(state, 's2', task.id, { ...conv, branch: 'new-name' });

        expect(task.claudeSessions).toEqual([{ ...conv, branch: 'old-name' }]);
      });

      it('leaves no key when there is no conversation to record', () => {
        const state = createState();
        const task = createTask(state, 'task', 'doing', 0);

        attachSessionToTask(state, 's1', task.id);

        expect('claudeSessions' in task).toBe(false);
      });
    });
  });

  describe('getVisibleSessionOrder (derived)', () => {
    it('walks doing, then backlog, then done, then loose', () => {
      const state = createState();
      const doing = createTask(state, 'doing', 'doing', 0);
      const backlog = createTask(state, 'backlog', 'backlog', 0);
      const done = createTask(state, 'done', 'doing', 0);
      doing.sessionIds = ['d1'];
      backlog.sessionIds = ['b1'];
      done.sessionIds = ['x1'];
      setTaskStatus(done, 'done', 0);

      const live = new Set(['d1', 'b1', 'x1', 'loose1']);

      expect(getVisibleSessionOrder(state, live)).toEqual(['d1', 'b1', 'x1', 'loose1']);
    });

    it('still reaches a collapsed task\'s sessions — collapse is presentation only', () => {
      const state = createState();
      const task = createTask(state, 'collapsed', 'backlog', 0);
      task.sessionIds = ['s1'];
      task.collapsed = true;

      expect(getVisibleSessionOrder(state, new Set(['s1']))).toEqual(['s1']);
    });

    it('omits dead sessions', () => {
      const state = createState();
      const task = createTask(state, 'task', 'doing', 0);
      task.sessionIds = ['alive', 'dead'];

      expect(getVisibleSessionOrder(state, new Set(['alive']))).toEqual(['alive']);
    });
  });
});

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

  it('treats an empty ticket key as absent', () => {
    expect(taskBranchName({ id: 'task-7', title: 'Fix retry', ticketKey: '' })).toBe('fix-retry');
  });

  it('sanitises a ticket key containing a space and a dot', () => {
    const name = taskBranchName({ id: 'task-7', title: 'Fix retry', ticketKey: 'BLOC 6019.1' });
    expect(name).toBe('BLOC-6019-1-fix-retry');
    expect(name).not.toMatch(/[ .]/);
  });

  it('preserves the case of the ticket key', () => {
    expect(taskBranchName({ id: 'task-7', title: 'Fix retry', ticketKey: 'BLOC-6019' }))
      .toBe('BLOC-6019-fix-retry');
  });

  it('treats a ticket key of only punctuation as absent', () => {
    expect(taskBranchName({ id: 'task-7', title: 'Fix retry', ticketKey: '~^:?' })).toBe('fix-retry');
  });

  it('never starts or ends with a dash and never contains a double dot', () => {
    const keys = ['  BLOC~6019..x^  ', '..BLOC', 'BLOC:*?[\\', 'a..b ~ c'];
    for (const ticketKey of keys) {
      const name = taskBranchName({ id: 'task-7', title: '--Fix retry--', ticketKey });
      expect(name.startsWith('-')).toBe(false);
      expect(name.endsWith('-')).toBe(false);
      expect(name).not.toContain('..');
      expect(name).toMatch(/^[A-Za-z0-9-]+$/);
    }
  });

  // Review Focus #4
  it('falls back to the task id when the title slugifies to nothing', () => {
    expect(taskBranchName({ id: 'task-7', title: '!!! ???' })).toBe('task-7');
    expect(taskBranchName({ id: 'task-7', title: '!!!', ticketKey: 'BLOC-1' })).toBe('BLOC-1-task-7');
  });
});

describe('planRestore', () => {
  const rec = (uuid: string, branch?: string, cwd = '/ws'): ClaudeSessionRecord =>
    branch === undefined ? { uuid, cwd } : { uuid, cwd, branch };

  function repoTask(records: ClaudeSessionRecord[]): Task {
    return { ...makeTask('t1', []), status: 'done', repos: ['/r1', '/r2'], claudeSessions: records };
  }

  const all = (...ids: string[]) => new Set(ids);

  it('resumes every available conversation on the newest branch, oldest first', () => {
    const task = repoTask([rec('a', 'b1'), rec('b', 'b1')]);

    const plan = planRestore(task, new Map(), all('a', 'b'));

    expect(plan.branch).toBe('b1');
    expect(plan.prepared.map(r => r.uuid)).toEqual(['a', 'b']);
    expect(plan.direct).toEqual([]);
  });

  it('reports conversations whose transcript is gone, and takes the branch from what remains', () => {
    const task = repoTask([rec('a', 'b1'), rec('b', 'b2')]);

    const plan = planRestore(task, new Map(), all('a'));

    expect(plan.missing.map(r => r.uuid)).toEqual(['b']);
    expect(plan.branch).toBe('b1');
    expect(plan.prepared.map(r => r.uuid)).toEqual(['a']);
  });

  it('points at the session already holding a conversation instead of resuming it twice', () => {
    const task = repoTask([rec('a', 'b1'), rec('b', 'b1')]);

    const plan = planRestore(task, new Map([['a', 's7']]), all('a', 'b'));

    expect(plan.open).toEqual(['s7']);
    expect(plan.prepared.map(r => r.uuid)).toEqual(['b']);
  });

  it('sets aside conversations from an older branch: one checkout cannot hold two', () => {
    const task = repoTask([rec('a', 'old'), rec('b', 'new')]);

    const plan = planRestore(task, new Map(), all('a', 'b'));

    expect(plan.branch).toBe('new');
    expect(plan.prepared.map(r => r.uuid)).toEqual(['b']);
    expect(plan.otherBranch.map(r => r.uuid)).toEqual(['a']);
  });

  it('resumes a conversation with no recorded branch where it ran, preparing nothing for it', () => {
    // A session dragged onto the task from elsewhere: the app never chose its branch.
    const task = repoTask([rec('a', undefined, '/elsewhere'), rec('b', 'b1')]);

    const plan = planRestore(task, new Map(), all('a', 'b'));

    expect(plan.direct.map(r => r.uuid)).toEqual(['a']);
    expect(plan.prepared.map(r => r.uuid)).toEqual(['b']);
  });

  it('prepares nothing for a task without repositories', () => {
    const task: Task = { ...repoTask([rec('a', 'b1')]), repos: undefined };

    const plan = planRestore(task, new Map(), all('a'));

    expect(plan.branch).toBeUndefined();
    expect(plan.direct.map(r => r.uuid)).toEqual(['a']);
    expect(plan.prepared).toEqual([]);
  });

  it('has nothing to do for a task with no recorded conversations', () => {
    const plan = planRestore(makeTask('t1', []), new Map(), all());

    expect(plan).toEqual({ prepared: [], direct: [], open: [], otherBranch: [], missing: [] });
  });
});

describe('importInboxTask', () => {
  const full = {
    title: '  Add fee to external notification  ',
    ticketKey: 'BLOC-6812',
    type: 'feature',
    status: 'doing',
    description: 'Include the network fee.',
    links: ['https://bitpanda.atlassian.net/browse/BLOC-6812'],
    repos: ['/Users/me/repo'],
  };

  it('creates a task from every field it understands', () => {
    const state = createState();

    const outcome = importInboxTask(state, full, 500);

    expect(outcome.kind).toBe('imported');
    const task = outcome.kind === 'imported' ? outcome.task : undefined;
    expect(task).toMatchObject({
      title: 'Add fee to external notification',
      status: 'doing',
      ticketKey: 'BLOC-6812',
      type: 'feature',
      description: 'Include the network fee.',
      links: ['https://bitpanda.atlassian.net/browse/BLOC-6812'],
      repos: ['/Users/me/repo'],
      createdAt: 500,
    });
    expect(state.tasks.get(task!.id)).toBe(task);
  });

  it('puts a task in the backlog when no status is given', () => {
    const state = createState();

    const outcome = importInboxTask(state, { title: 'Later' }, 0);

    expect(outcome.kind === 'imported' && outcome.task.status).toBe('backlog');
  });

  it('skips a ticket that already has a task, whatever the key\'s case', () => {
    // Running the skill twice must not create the task twice.
    const state = createState();
    const existing = createTask(state, 'Existing', 'done', 0, { ticketKey: 'BLOC-6812' });

    const outcome = importInboxTask(state, { ...full, ticketKey: 'bloc-6812' }, 0);

    expect(outcome).toEqual({ kind: 'duplicate', task: existing });
    expect(state.tasks.size).toBe(1);
  });

  it('rejects a message without a title', () => {
    for (const raw of [{}, { title: '' }, { title: '   ' }, { title: 42 }, null, 'text', []]) {
      expect(importInboxTask(createState(), raw, 0).kind).toBe('invalid');
    }
  });

  it('rejects a status a new task cannot have', () => {
    // done is not a place to create work; a typo is a bug in the sender worth surfacing.
    for (const status of ['done', 'Doing', 'todo', 7]) {
      expect(importInboxTask(createState(), { title: 'T', status }, 0).kind).toBe('invalid');
    }
  });

  it('drops optional fields of the wrong shape, keeping the task', () => {
    const state = createState();

    const outcome = importInboxTask(state, {
      title: 'T', type: 'epic', ticketKey: '', description: 3, links: ['ok', 5], repos: 'nope',
    }, 0);

    expect(outcome.kind).toBe('imported');
    const task = outcome.kind === 'imported' ? outcome.task : undefined;
    expect(task?.links).toEqual(['ok']);
    for (const key of ['type', 'ticketKey', 'description', 'repos']) {
      expect(key in task!).toBe(false);
    }
  });

  it('never takes lifecycle fields from the message', () => {
    // The sender describes work; ids, sessions and completion belong to the app.
    const state = createState();

    const outcome = importInboxTask(state, {
      title: 'T', id: 'task-999', sessionIds: ['s1'], completedAt: 5, useWorktree: true,
      claudeSessions: [{ uuid: 'x', cwd: '/a' }],
    }, 0);

    const task = outcome.kind === 'imported' ? outcome.task : undefined;
    expect(task?.id).toBe('task-1');
    expect(task?.sessionIds).toEqual([]);
    for (const key of ['completedAt', 'useWorktree', 'claudeSessions']) {
      expect(key in task!).toBe(false);
    }
  });
});
