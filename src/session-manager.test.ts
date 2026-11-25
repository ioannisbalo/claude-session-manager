import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'events';

// --- Mock node-pty ---

type DataCallback = (data: string) => void;
type ExitCallback = (e: { exitCode: number }) => void;

class MockPty {
  onDataCb: DataCallback | null = null;
  onExitCb: ExitCallback | null = null;
  written: string[] = [];
  killed = false;
  lastCols = 0;
  lastRows = 0;
  pid = 12345;

  onData(cb: DataCallback) { this.onDataCb = cb; }
  onExit(cb: ExitCallback) { this.onExitCb = cb; }
  write(data: string) { this.written.push(data); }
  kill() { this.killed = true; }
  resize(cols: number, rows: number) { this.lastCols = cols; this.lastRows = rows; }

  // Test helpers
  simulateData(data: string) { this.onDataCb?.(data); }
  simulateExit(exitCode: number) { this.onExitCb?.({ exitCode }); }
}

let lastSpawnedPty: MockPty;
let lastSpawnArgs: { command: string; args: string[]; opts: Record<string, unknown> };

vi.mock('node-pty', () => ({
  spawn: (command: string, args: string[], opts: Record<string, unknown>) => {
    lastSpawnedPty = new MockPty();
    lastSpawnArgs = { command, args, opts };
    return lastSpawnedPty;
  },
}));

// --- Mock TransitionLogger ---

const loggedEntries: unknown[] = [];
const loggedCorrections: unknown[] = [];

vi.mock('./transition-logger', () => {
  return {
    default: class MockTransitionLogger {
      log(entry: unknown) { loggedEntries.push(entry); }
      logCorrection(...args: unknown[]) { loggedCorrections.push(args); }
      getLogPath() { return '/mock/log/path'; }
    },
  };
});

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// --- Import after mocks ---

import SessionManager from './session-manager';

describe('SessionManager', () => {
  let sm: SessionManager;
  /** Conversation ids that have a transcript on disk, as the stubbed lookup reports them. */
  let transcripts: Set<string>;

  beforeEach(() => {
    vi.useFakeTimers();
    loggedEntries.length = 0;
    loggedCorrections.length = 0;
    transcripts = new Set();
    sm = new SessionManager('/mock/userData', (uuid) => transcripts.has(uuid));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function createTestSession(cwd = '/projects/test', options?: { continue?: boolean; resume?: string }) {
    const session = sm.createSession(cwd, options);
    return { session, pty: lastSpawnedPty };
  }

  describe('createSession', () => {
    it('spawns claude with correct cwd', () => {
      createTestSession('/projects/myapp');
      expect(lastSpawnArgs.command).toBe('claude');
      expect(lastSpawnArgs.opts.cwd).toBe('/projects/myapp');
    });

    it('passes --continue flag when requested', () => {
      createTestSession('/projects/myapp', { continue: true });
      expect(lastSpawnArgs.args).toEqual(['--continue']);
    });

    it('starts a fresh conversation under an id it chose, and records that id', () => {
      const { session } = createTestSession('/projects/myapp');
      expect(session.claudeSessionId).toMatch(UUID);
      expect(lastSpawnArgs.args).toEqual(['--session-id', session.claudeSessionId]);
    });

    it('gives every fresh session its own conversation id', () => {
      const { session: a } = createTestSession();
      const { session: b } = createTestSession();
      expect(a.claudeSessionId).not.toBe(b.claudeSessionId);
    });

    it('does not know the conversation id of a --continue session', () => {
      // --continue picks whichever conversation is newest in the directory; the
      // id is Claude's choice, so recording a guess would be worse than nothing.
      const { session } = createTestSession('/projects/myapp', { continue: true });
      expect(session.claudeSessionId).toBeUndefined();
    });

    describe('resume', () => {
      const id = '0b6f2c7e-4a1d-4c3b-9e8f-2d5a6b7c8d9e';

      it('resumes the conversation when its transcript exists', () => {
        transcripts.add(id);
        const { session } = createTestSession('/projects/myapp', { resume: id });
        expect(lastSpawnArgs.args).toEqual(['--resume', id]);
        expect(session.claudeSessionId).toBe(id);
      });

      it('starts a fresh conversation under the same id when there is no transcript', () => {
        // A session opened and never typed in leaves no transcript, and
        // `--resume` on it fails. Reusing the id keeps the task's record valid.
        const { session } = createTestSession('/projects/myapp', { resume: id });
        expect(lastSpawnArgs.args).toEqual(['--session-id', id]);
        expect(session.claudeSessionId).toBe(id);
      });

      it('takes precedence over continue', () => {
        transcripts.add(id);
        createTestSession('/projects/myapp', { resume: id, continue: true });
        expect(lastSpawnArgs.args).toEqual(['--resume', id]);
      });

      it('never passes a value that is not a UUID to the CLI', () => {
        // The id comes from a state file that may have been hand-edited; a value
        // like "--dangerously-skip-permissions" must not reach the argv.
        transcripts.add('--dangerously-skip-permissions');
        const { session } = createTestSession('/projects/myapp', { resume: '--dangerously-skip-permissions' });
        expect(lastSpawnArgs.args).toEqual(['--session-id', session.claudeSessionId]);
        expect(session.claudeSessionId).toMatch(UUID);
      });
    });

    it('sets session name from path basename', () => {
      const { session } = createTestSession('/projects/myapp');
      expect(session.name).toBe('myapp');
    });

    it('starts with idle status and empty buffer', () => {
      const { session } = createTestSession();
      expect(session.status).toBe('idle');
      expect(session.buffer).toBe('');
    });

    it('assigns unique incrementing IDs', () => {
      const { session: s1 } = createTestSession();
      const { session: s2 } = createTestSession();
      expect(s1.id).not.toBe(s2.id);
      expect(Number(s2.id)).toBeGreaterThan(Number(s1.id));
    });

    it('stores session in sessions map', () => {
      const { session } = createTestSession();
      expect(sm.sessions.get(session.id)).toBe(session);
    });
  });

  describe('PTY data handling', () => {
    it('accumulates output in session buffer', () => {
      const { session, pty } = createTestSession();
      pty.simulateData('hello ');
      pty.simulateData('world');
      expect(session.buffer).toBe('hello world');
    });

    it('emits output event with session id and data', () => {
      const { session, pty } = createTestSession();
      const outputs: [string, string][] = [];
      sm.on('output', (id, data) => outputs.push([id, data]));

      pty.simulateData('chunk1');
      pty.simulateData('chunk2');
      expect(outputs).toEqual([
        [session.id, 'chunk1'],
        [session.id, 'chunk2'],
      ]);
    });

    it('caps buffer at 1MB, keeping last 512KB', () => {
      const { session, pty } = createTestSession();
      // Feed just over 1MB
      const chunk = 'x'.repeat(600 * 1024);
      pty.simulateData(chunk);
      pty.simulateData(chunk);
      expect(session.buffer.length).toBe(512 * 1024);
    });

    it('preserves recent data when buffer overflows', () => {
      const { session, pty } = createTestSession();
      // Fill with 'a' then overflow with 'b'
      pty.simulateData('a'.repeat(1024 * 1024));
      pty.simulateData('MARKER');
      // Buffer should have been sliced, MARKER should be at the end
      expect(session.buffer.endsWith('MARKER')).toBe(true);
    });
  });

  describe('PTY exit handling', () => {
    it('sets status to done on exit', () => {
      const { session, pty } = createTestSession();
      pty.simulateExit(0);
      expect(session.status).toBe('done');
    });

    it('emits state-change and exit events', () => {
      const { session, pty } = createTestSession();
      const stateChanges: [string, string][] = [];
      const exits: [string, number][] = [];
      sm.on('state-change', (id, state) => stateChanges.push([id, state]));
      sm.on('exit', (id, code) => exits.push([id, code]));

      pty.simulateExit(1);
      expect(stateChanges).toEqual([[session.id, 'done']]);
      expect(exits).toEqual([[session.id, 1]]);
    });
  });

  describe('write', () => {
    it('forwards data to PTY', () => {
      const { session, pty } = createTestSession();
      sm.write(session.id, 'hello');
      expect(pty.written).toEqual(['hello']);
    });

    it('calls markUserInput on state detector when data contains newline', () => {
      const { session, pty } = createTestSession();
      const spy = vi.spyOn(session.stateDetector, 'markUserInput');
      sm.write(session.id, 'some command\r');
      expect(spy).toHaveBeenCalled();
      expect(pty.written).toEqual(['some command\r']);
    });

    it('does not call markUserInput for data without newline when idle', () => {
      const { session } = createTestSession();
      const spy = vi.spyOn(session.stateDetector, 'markUserInput');
      sm.write(session.id, 'partial');
      expect(spy).not.toHaveBeenCalled();
    });

    it('calls markUserInput for single-keypress input when needs-input', () => {
      const { session } = createTestSession();
      session.status = 'needs-input';
      const spy = vi.spyOn(session.stateDetector, 'markUserInput');
      sm.write(session.id, 'y');
      expect(spy).toHaveBeenCalled();
    });

    it('does not call markUserInput for CSI sequences when needs-input (mouse/focus)', () => {
      const { session } = createTestSession();
      session.status = 'needs-input';
      const spy = vi.spyOn(session.stateDetector, 'markUserInput');
      // Mouse click event from xterm
      sm.write(session.id, '\x1b[M !!');
      expect(spy).not.toHaveBeenCalled();
      // Focus-in event
      sm.write(session.id, '\x1b[I');
      expect(spy).not.toHaveBeenCalled();
    });

    it('is a no-op when session status is done', () => {
      const { session, pty } = createTestSession();
      session.status = 'done';
      sm.write(session.id, 'should not arrive');
      expect(pty.written).toEqual([]);
    });

    it('is a no-op for non-existent session', () => {
      // Should not throw
      sm.write('nonexistent', 'data');
    });
  });

  describe('resize', () => {
    it('forwards resize to PTY', () => {
      const { session, pty } = createTestSession();
      sm.resize(session.id, 200, 50);
      expect(pty.lastCols).toBe(200);
      expect(pty.lastRows).toBe(50);
    });

    it('forwards resize to the state detector', () => {
      const { session } = createTestSession();
      const spy = vi.spyOn(session.stateDetector, 'resize');
      sm.resize(session.id, 200, 50);
      expect(spy).toHaveBeenCalledWith(200, 50);
    });

    it('is a no-op when session status is done', () => {
      const { session, pty } = createTestSession();
      session.status = 'done';
      sm.resize(session.id, 200, 50);
      expect(pty.lastCols).toBe(0);
    });

    it('is a no-op for non-existent session', () => {
      sm.resize('nonexistent', 200, 50);
    });
  });

  describe('getBuffer', () => {
    it('returns session buffer', () => {
      const { session, pty } = createTestSession();
      pty.simulateData('hello');
      expect(sm.getBuffer(session.id)).toBe('hello');
    });

    it('returns empty string for non-existent session', () => {
      expect(sm.getBuffer('nonexistent')).toBe('');
    });
  });

  describe('getSessions', () => {
    it('returns all sessions as an array', () => {
      createTestSession('/a');
      createTestSession('/b');
      expect(sm.getSessions()).toHaveLength(2);
    });

    it('returns empty array when no sessions', () => {
      expect(sm.getSessions()).toEqual([]);
    });
  });

  describe('correctState', () => {
    it('updates session status and emits state-change', () => {
      const { session } = createTestSession();
      const stateChanges: [string, string][] = [];
      sm.on('state-change', (id, state) => stateChanges.push([id, state]));

      sm.correctState(session.id, 'needs-input');
      expect(session.status).toBe('needs-input');
      expect(stateChanges).toEqual([[session.id, 'needs-input']]);
    });

    it('logs correction via transition logger', () => {
      const { session } = createTestSession();
      sm.correctState(session.id, 'working');
      expect(loggedCorrections).toHaveLength(1);
      expect(loggedCorrections[0]).toEqual([session.id, session.name, 'idle', 'working']);
    });

    it('is a no-op for non-existent session', () => {
      sm.correctState('nonexistent', 'idle');
      expect(loggedCorrections).toHaveLength(0);
    });
  });

  describe('getTransitionLogPath', () => {
    it('returns the log path from transition logger', () => {
      expect(sm.getTransitionLogPath()).toBe('/mock/log/path');
    });
  });

  describe('restartSession', () => {
    const id = '0b6f2c7e-4a1d-4c3b-9e8f-2d5a6b7c8d9e';

    function startedSession() {
      transcripts.add(id);
      return createTestSession('/projects/myapp', { resume: id });
    }

    it('resumes the same conversation in the same directory, under the same app id', () => {
      const { session, pty: oldPty } = startedSession();

      expect(sm.restartSession(session.id)).toBe(true);

      expect(lastSpawnedPty).not.toBe(oldPty);
      expect(lastSpawnArgs.args).toEqual(['--resume', id]);
      expect(lastSpawnArgs.opts.cwd).toBe('/projects/myapp');
      expect(sm.sessions.get(session.id)).toBe(session);
      expect(session.ptyProcess).toBe(lastSpawnedPty);
    });

    it('kills the old process and disposes its detector', () => {
      const { session, pty: oldPty } = startedSession();
      const disposeSpy = vi.spyOn(session.stateDetector, 'dispose');

      sm.restartSession(session.id);

      expect(oldPty.killed).toBe(true);
      expect(disposeSpy).toHaveBeenCalled();
    });

    it('ignores the old process exiting after the restart', () => {
      // Killing a PTY reports its exit asynchronously; taken at face value it
      // would mark the session that just restarted as done.
      const { session, pty: oldPty } = startedSession();
      const exits: string[] = [];
      sm.on('exit', (sid) => exits.push(sid));

      sm.restartSession(session.id);
      oldPty.simulateExit(0);

      expect(exits).toEqual([]);
      expect(session.status).not.toBe('done');
    });

    it('ignores output from the old process, and starts the buffer afresh', () => {
      const { session, pty: oldPty } = startedSession();
      oldPty.simulateData('before');

      sm.restartSession(session.id);
      oldPty.simulateData('stale');
      lastSpawnedPty.simulateData('after');

      expect(session.buffer).toBe('after');
    });

    it('spawns at the size the session was last resized to', () => {
      const { session } = startedSession();
      sm.resize(session.id, 180, 44);

      sm.restartSession(session.id);

      expect(lastSpawnArgs.opts.cols).toBe(180);
      expect(lastSpawnArgs.opts.rows).toBe(44);
    });

    it('brings back a session whose process had exited', () => {
      const { session, pty: oldPty } = startedSession();
      oldPty.simulateExit(0);
      expect(session.status).toBe('done');

      expect(sm.restartSession(session.id)).toBe(true);

      expect(session.status).toBe('idle');
      sm.write(session.id, 'x');
      expect(lastSpawnedPty.written).toEqual(['x']);
    });

    it('announces a restart, not a state change', () => {
      // A state change to idle reads as "finished working" and raises a
      // notification; restarting every session must not raise one each.
      const { session } = startedSession();
      session.status = 'working';
      const changes: string[] = [];
      const restarts: string[] = [];
      sm.on('state-change', (sid) => changes.push(sid));
      sm.on('restarted', (sid) => restarts.push(sid));

      sm.restartSession(session.id);

      expect(session.status).toBe('idle');
      expect(changes).toEqual([]);
      expect(restarts).toEqual([session.id]);
    });

    it('refuses a session whose conversation it does not know', () => {
      // A --continue session: restarting would have to guess the conversation.
      const { session, pty } = createTestSession('/projects/myapp', { continue: true });

      expect(sm.restartSession(session.id)).toBe(false);
      expect(pty.killed).toBe(false);
    });

    it('refuses an unknown session', () => {
      expect(sm.restartSession('nonexistent')).toBe(false);
    });
  });

  describe('killSession', () => {
    it('disposes state detector, kills PTY, and removes from map', () => {
      const { session, pty } = createTestSession();
      const disposeSpy = vi.spyOn(session.stateDetector, 'dispose');

      sm.killSession(session.id);
      expect(disposeSpy).toHaveBeenCalled();
      expect(pty.killed).toBe(true);
      expect(sm.sessions.has(session.id)).toBe(false);
    });

    it('is a no-op for non-existent session', () => {
      sm.killSession('nonexistent');
    });
  });

  describe('killAll', () => {
    it('kills all sessions and clears the map', () => {
      const { pty: pty1 } = createTestSession('/a');
      const { pty: pty2 } = createTestSession('/b');

      sm.killAll();
      expect(pty1.killed).toBe(true);
      expect(pty2.killed).toBe(true);
      expect(sm.sessions.size).toBe(0);
    });

    it('disposes all state detectors', () => {
      const { session: s1 } = createTestSession('/a');
      const { session: s2 } = createTestSession('/b');
      const spy1 = vi.spyOn(s1.stateDetector, 'dispose');
      const spy2 = vi.spyOn(s2.stateDetector, 'dispose');

      sm.killAll();
      expect(spy1).toHaveBeenCalled();
      expect(spy2).toHaveBeenCalled();
    });
  });

  describe('state detection integration', () => {
    it('emits state-change when PTY output triggers state detection', () => {
      const { session, pty } = createTestSession();
      const stateChanges: [string, string][] = [];
      sm.on('state-change', (id, state) => stateChanges.push([id, state]));

      // Simulate user input → working, then idle prompt after quiet period
      sm.write(session.id, 'do something\r');
      expect(stateChanges).toEqual([[session.id, 'working']]);

      stateChanges.length = 0;
      pty.simulateData('❯ \n');
      vi.advanceTimersByTime(6000);
      expect(stateChanges).toEqual([[session.id, 'idle']]);
    });

    it('logs transitions via transition logger', () => {
      const { session, pty } = createTestSession();
      sm.write(session.id, 'command\r');
      pty.simulateData('(y/n)\n');
      vi.advanceTimersByTime(6000);

      expect(loggedEntries.length).toBeGreaterThan(0);
      const entry = loggedEntries[loggedEntries.length - 1] as Record<string, unknown>;
      expect(entry.sessionId).toBe(session.id);
      expect(entry.to).toBe('needs-input');
    });
  });
});
