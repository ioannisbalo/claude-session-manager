import { EventEmitter } from 'events';
import { execSync } from 'child_process';
import { randomUUID } from 'crypto';
import path from 'path';
import * as pty from 'node-pty';
import StateDetector, { SessionState } from './state-detector';
import TransitionLogger from './transition-logger';
import { isConversationId, transcriptExists } from './claude-transcripts';

function resolveShellPath(): string {
  try {
    return execSync('zsh -ilc "echo $PATH"', { encoding: 'utf-8' }).trim();
  } catch {
    return process.env.PATH || '';
  }
}

const shellPath = resolveShellPath();

export interface Session {
  id: string;
  name: string;
  cwd: string;
  ptyProcess: pty.IPty;
  status: SessionState;
  buffer: string;
  stateDetector: StateDetector;
  /**
   * Claude Code's own id for the conversation, which `claude --resume` takes. Unlike `id`, which
   * is this process's counter, it survives a restart. Absent only for a `--continue` session,
   * where Claude picks the conversation and the app cannot know which one.
   */
  claudeSessionId?: string;
  /** The size last asked for, so a restarted process starts at it rather than the default. */
  cols: number;
  rows: number;
}

/** A session before its process is attached; launch() supplies the rest. */
type SessionCore = Omit<Session, 'ptyProcess' | 'stateDetector'> & Partial<Pick<Session, 'ptyProcess' | 'stateDetector'>>;

export interface CreateSessionOptions {
  /** Continue the newest conversation in the directory. The legacy restore path. */
  continue?: boolean;
  /** Resume this conversation id. Takes precedence over `continue`. */
  resume?: string;
}

let nextId = 1;

const INITIAL_COLS = 120;
const INITIAL_ROWS = 30;

class SessionManager extends EventEmitter {
  sessions: Map<string, Session> = new Map();
  private transitionLogger: TransitionLogger;

  constructor(
    userDataPath: string,
    private hasTranscript: (uuid: string) => boolean = transcriptExists,
  ) {
    super();
    this.transitionLogger = new TransitionLogger(userDataPath);
  }

  /**
   * The CLI arguments for a session, and the conversation id it will run under.
   *
   * The resume id comes from the state file, which may be hand-edited, so it is checked against
   * the UUID shape before it goes anywhere near the argv. A valid id with no transcript is started
   * fresh under that same id: `--resume` would fail on it, and keeping the id keeps the task's
   * record pointing at the conversation the user will now have.
   */
  private claudeArgs(options?: CreateSessionOptions): { args: string[]; claudeSessionId?: string } {
    const resume = options?.resume;
    if (isConversationId(resume)) {
      return this.hasTranscript(resume)
        ? { args: ['--resume', resume], claudeSessionId: resume }
        : { args: ['--session-id', resume], claudeSessionId: resume };
    }
    if (options?.continue) return { args: ['--continue'] };
    const fresh = randomUUID();
    return { args: ['--session-id', fresh], claudeSessionId: fresh };
  }

  createSession(cwd: string, options?: CreateSessionOptions): Session {
    const { args, claudeSessionId } = this.claudeArgs(options);
    const core: SessionCore = {
      id: String(nextId++),
      name: path.basename(cwd),
      cwd,
      status: 'idle',
      buffer: '',
      claudeSessionId,
      cols: INITIAL_COLS,
      rows: INITIAL_ROWS,
    };
    const session: Session = Object.assign(core, this.launch(core, args));
    this.sessions.set(session.id, session);
    return session;
  }

  /**
   * Replace a session's process with a fresh `claude --resume` of the same conversation, in the
   * same directory and under the same app id — so its row, its task and navigation are untouched.
   * This is how a Claude Code update reaches a running session: the binary is resolved at spawn.
   *
   * Refused (false) for a session whose conversation is unknown: a `--continue` session would have
   * to guess, and the guess could be another session's conversation. Works on an exited session.
   */
  restartSession(id: string): boolean {
    const session = this.sessions.get(id);
    if (!session?.claudeSessionId) return false;

    session.stateDetector.dispose();
    try {
      session.ptyProcess.kill();
    } catch { /* already exited */ }
    session.buffer = '';

    const { args } = this.claudeArgs({ resume: session.claudeSessionId });
    Object.assign(session, this.launch(session, args));
    // Announced as a restart, not a state change: a change to idle reads as "finished working",
    // and the notification service would raise one for every session restarted.
    session.status = 'idle';
    this.emit('restarted', id);
    return true;
  }

  /**
   * Spawn the process and its detector for `session`. Every callback first checks that its process
   * is still the session's: a replaced process keeps emitting — its exit in particular arrives
   * after the kill — and must not mark the restarted session done or write into its buffer.
   */
  private launch(session: SessionCore, args: string[]): Pick<Session, 'ptyProcess' | 'stateDetector'> {
    const env: Record<string, string> = {
      ...process.env as Record<string, string>,
      PATH: shellPath,
      TERM: 'xterm-256color',
    };

    const ptyProcess = pty.spawn('claude', args, {
      name: 'xterm-256color',
      cols: session.cols,
      rows: session.rows,
      cwd: session.cwd,
      env,
    });
    const current = () => session.ptyProcess === ptyProcess;

    const stateDetector = new StateDetector(
      (newState: SessionState) => {
        if (current() && newState !== session.status) {
          session.status = newState;
          this.emit('state-change', session.id, newState);
        }
      },
      (detail) => {
        // Log all non-working transitions
        this.transitionLogger.log({
          timestamp: new Date().toISOString(),
          sessionId: session.id,
          sessionName: session.name,
          from: detail.from,
          to: detail.to,
          linesExamined: detail.linesExamined,
          matchedPattern: detail.matchedPattern,
          trigger: detail.trigger,
        });
      },
      { cols: session.cols, rows: session.rows },
    );

    ptyProcess.onData((data: string) => {
      if (!current()) return;
      session.buffer += data;
      // Cap buffer at 1MB to prevent memory issues
      if (session.buffer.length > 1024 * 1024) {
        session.buffer = session.buffer.slice(-512 * 1024);
      }
      this.emit('output', session.id, data);
      stateDetector.feed(data);
    });

    ptyProcess.onExit(({ exitCode }: { exitCode: number }) => {
      if (!current()) return;
      session.status = 'done';
      this.emit('state-change', session.id, 'done');
      this.emit('exit', session.id, exitCode);
    });

    return { ptyProcess, stateDetector };
  }

  write(id: string, data: string): void {
    const session = this.sessions.get(id);
    if (session && session.status !== 'done') {
      // Newlines = user submitted a command. Any keypress while in needs-input
      // = user answered a permission prompt (y, n, Tab, digit — no newline).
      // Filter out CSI control sequences (mouse clicks, focus events) that xterm
      // sends on terminal interaction — these aren't real prompt responses.
      const hasNewline = data.includes('\r') || data.includes('\n');
      const isPromptResponse = session.status === 'needs-input'
        && !data.startsWith('\x1b[')
        && data !== '';
      if (hasNewline || isPromptResponse) {
        session.stateDetector.markUserInput();
      }
      session.ptyProcess.write(data);
    }
  }

  resize(id: string, cols: number, rows: number): void {
    const session = this.sessions.get(id);
    if (session && session.status !== 'done') {
      session.cols = cols;
      session.rows = rows;
      session.ptyProcess.resize(cols, rows);
      // Keep the detector's headless screen in sync so wrapping matches
      // what the real terminal renders.
      session.stateDetector.resize(cols, rows);
    }
  }

  getBuffer(id: string): string {
    const session = this.sessions.get(id);
    return session ? session.buffer : '';
  }

  getSessions(): Session[] {
    return Array.from(this.sessions.values());
  }

  correctState(id: string, correctState: SessionState): void {
    const session = this.sessions.get(id);
    if (!session) return;

    const wrongState = session.status;
    this.transitionLogger.logCorrection(id, session.name, wrongState, correctState);

    session.status = correctState;
    this.emit('state-change', id, correctState);
  }

  getTransitionLogPath(): string {
    return this.transitionLogger.getLogPath();
  }

  killSession(id: string): void {
    const session = this.sessions.get(id);
    if (session) {
      session.stateDetector.dispose();
      session.ptyProcess.kill();
      this.sessions.delete(id);
    }
  }

  killAll(): void {
    for (const session of this.sessions.values()) {
      session.stateDetector.dispose();
      session.ptyProcess.kill();
    }
    this.sessions.clear();
  }
}

export default SessionManager;
