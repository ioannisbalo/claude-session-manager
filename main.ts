import { app, BrowserWindow, Menu, ipcMain, dialog, shell, globalShortcut, IpcMainInvokeEvent, IpcMainEvent } from 'electron';
import os from 'os';
import fs from 'fs';
import path from 'path';
import SessionManager, { CreateSessionOptions, Session } from './src/session-manager';
import { isConversationId, transcriptExists } from './src/claude-transcripts';
import { inboxDir, scanInbox, finishInboxFile } from './src/inbox';
import { writeFileAtomic } from './src/atomic-write';
import NotificationService from './src/notification';
import { createTaskWorktrees, removeTaskWorktrees, worktreeRoot, WorktreeError } from './src/worktree';
import { checkoutTaskBranches } from './src/branch';
import { createSymlinkWorkspace, removeWorkspace, workspaceRoot } from './src/workspace';
import type { TaskWorktree } from './src/app-state-logic';

const STATE_FILE = 'session-state.json';
const WINDOW_STATE_FILE = 'window-state.json';

app.name = 'Claude Session Manager';

let mainWindow: BrowserWindow | null = null;
let sessionManager: SessionManager | null = null;
let lastKnownState: string | null = null;
let statePath = '';
let userDataPath = '';

/**
 * Hand a URL to the user's default browser, or ignore it.
 *
 * http/https only, and deliberately so: terminal output is not trusted input — a repository can
 * print an OSC 8 hyperlink — and shell.openExternal on an arbitrary scheme hands that string to
 * whatever the OS has registered for it.
 */
/** What the renderer learns about a session it just created. */
function sessionInfo(session: Session) {
  return {
    id: session.id,
    name: session.name,
    cwd: session.cwd,
    status: session.status,
    claudeSessionId: session.claudeSessionId,
  };
}

function openInBrowser(url: string): void {
  if (url.startsWith('https://') || url.startsWith('http://')) {
    void shell.openExternal(url);
  }
}

function loadWindowState(userDataPath: string): { width: number; height: number; x?: number; y?: number } {
  try {
    const raw = fs.readFileSync(path.join(userDataPath, WINDOW_STATE_FILE), 'utf-8');
    const s = JSON.parse(raw);
    if (typeof s.width === 'number' && typeof s.height === 'number') return s;
  } catch { /* first run or corrupt file */ }
  return { width: 1200, height: 800 };
}

function saveWindowState(userDataPath: string, win: BrowserWindow): void {
  // Use getNormalBounds so we don't save maximised/minimised dimensions.
  const b = win.getNormalBounds();
  fs.writeFileSync(
    path.join(userDataPath, WINDOW_STATE_FILE),
    JSON.stringify({ width: b.width, height: b.height, x: b.x, y: b.y }),
    'utf-8',
  );
}

function createWindow(): void {
  userDataPath = app.getPath('userData');
  const winState = loadWindowState(userDataPath);

  mainWindow = new BrowserWindow({
    width: winState.width,
    height: winState.height,
    x: winState.x,
    y: winState.y,
    minWidth: 800,
    minHeight: 500,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      nodeIntegration: false,
      contextIsolation: true,
    },
    titleBarStyle: 'hiddenInset',
    trafficLightPosition: { x: 12, y: 12 },
  });

  // Nothing in this app may open a URL in an Electron window. One would be a bare Chromium with
  // none of the user's browser profile — no session, no extensions, no settings — which is worse
  // than useless for the links that actually get clicked here (tickets, MRs, docs).
  //
  // xterm's OSC 8 handling is the path that reached this in practice; terminal.ts routes that to
  // the IPC directly. These two are the backstop for everything else, including window.open from
  // any future UI code, so the failure cannot come back by another route.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    openInBrowser(url);
    return { action: 'deny' };
  });

  // Renderer-initiated navigation only: loadFile from the main process does not fire this, so
  // the app's own UI still loads. A link that would replace the UI opens in the browser instead.
  mainWindow.webContents.on('will-navigate', (event, url) => {
    event.preventDefault();
    openInBrowser(url);
  });

  const appName = 'Claude Session Manager';
  const menuTemplate: Electron.MenuItemConstructorOptions[] = [
    {
      label: appName,
      submenu: [
        { role: 'about', label: `About ${appName}` },
        { type: 'separator' },
        {
          // The way a Claude Code update reaches running sessions: the binary is resolved at spawn.
          label: 'Restart All Sessions',
          click: () => mainWindow?.webContents.send('restart-all-sessions'),
        },
        { type: 'separator' },
        { role: 'hide', label: `Hide ${appName}` },
        { role: 'hideOthers' },
        { role: 'unhide' },
        { type: 'separator' },
        { role: 'quit', label: `Quit ${appName}` },
      ],
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'selectAll' },
      ],
    },
    {
      label: 'View',
      submenu: [
        { role: 'toggleDevTools' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
    {
      label: 'Window',
      submenu: [
        { role: 'minimize' },
        { role: 'zoom' },
        { role: 'close' },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(menuTemplate));

  mainWindow.loadFile(path.join(__dirname, 'src', 'renderer', 'index.html'));

  mainWindow.once('ready-to-show', () => {
    mainWindow?.show();
  });

  const win = mainWindow;

  sessionManager = new SessionManager(app.getPath('userData'));
  const notificationService = new NotificationService(sessionManager, win);

  sessionManager.on('output', (sessionId: string, data: string) => {
    if (!win.isDestroyed()) win.webContents.send('session:output', sessionId, data);
  });

  sessionManager.on('state-change', (sessionId: string, state: string) => {
    if (!win.isDestroyed()) win.webContents.send('session:state', sessionId, state);
  });

  sessionManager.on('exit', (sessionId: string, exitCode: number) => {
    if (!win.isDestroyed()) win.webContents.send('session:exit', sessionId, exitCode);
  });

  // --- Restart: a fresh process resuming the same conversation ---

  // A session mid-turn loses that turn when its process is replaced, so it is confirmed first.
  const isBusy = (s: Session) => s.status === 'working' || s.status === 'needs-input';

  // Emitted synchronously by restartSession, so it reaches the renderer before the new process's
  // first output (a later tick): the old screen is cleared before anything new is written to it.
  sessionManager.on('restarted', (sessionId: string) => {
    if (!win.isDestroyed()) win.webContents.send('session:restarted', sessionId);
  });

  ipcMain.handle('session:restart', async (
    _event: IpcMainInvokeEvent, sessionId: string,
  ): Promise<'restarted' | 'cancelled' | 'refused'> => {
    const session = sessionManager!.sessions.get(sessionId);
    if (!session?.claudeSessionId) return 'refused';
    if (isBusy(session)) {
      const { response } = await dialog.showMessageBox(win, {
        type: 'question',
        buttons: ['Restart', 'Cancel'],
        defaultId: 1,
        cancelId: 1,
        message: `Restart "${session.name}"?`,
        detail: 'It is in the middle of a turn, which will be lost. The conversation itself is resumed.',
      });
      if (response !== 0) return 'cancelled';
    }
    return sessionManager!.restartSession(sessionId) ? 'restarted' : 'refused';
  });

  // Running sessions only: an exited one is restarted from its own row when it is wanted back.
  ipcMain.handle('session:restart-all', async (): Promise<{ restarted: number; unknown: number; cancelled: boolean }> => {
    const running = sessionManager!.getSessions().filter(s => s.status !== 'done');
    const known = running.filter(s => s.claudeSessionId);
    const unknown = running.length - known.length;
    const busy = known.filter(isBusy);
    let targets = known;

    if (busy.length > 0) {
      const idle = known.length - busy.length;
      const buttons = idle > 0
        ? [`Restart the ${idle} idle only`, 'Restart all', 'Cancel']
        : ['Restart all', 'Cancel'];
      const { response } = await dialog.showMessageBox(win, {
        type: 'question',
        buttons,
        defaultId: 0,
        cancelId: buttons.length - 1,
        message: `${busy.length} of ${known.length} sessions ${busy.length === 1 ? 'is' : 'are'} in the middle of a turn`,
        detail: 'Restarting one loses its current turn; its conversation is resumed either way.',
      });
      if (response === buttons.length - 1) return { restarted: 0, unknown, cancelled: true };
      if (idle > 0 && response === 0) targets = known.filter(s => !isBusy(s));
    }

    let restarted = 0;
    for (const s of targets) if (sessionManager!.restartSession(s.id)) restarted++;
    return { restarted, unknown, cancelled: false };
  });

  // Keyboard shortcuts. Handled here (not the renderer) so xterm.js can't swallow them.
  // - Cmd+N (macOS) / Ctrl+N (Linux/Windows): new session
  // - Cmd+Up/Down (macOS) / Ctrl+Shift+Up/Down (Linux/Windows): switch session
  win.webContents.on('before-input-event', (_event, input) => {
    if (input.type !== 'keyDown') return;

    if ((input.meta || input.control) && input.key === 'n') {
      win.webContents.send('new-session');
      return;
    }

    const navModifier = input.meta || (input.control && input.shift);
    if (navModifier && (input.key === 'ArrowUp' || input.key === 'ArrowDown')) {
      win.webContents.send('nav-session', input.key === 'ArrowDown' ? 'next' : 'prev');
    }
  });

  ipcMain.handle('session:create', async () => {
    const result = await dialog.showOpenDialog(win, {
      properties: ['openDirectory'],
      title: 'Choose working directory for Claude session',
    });
    if (result.canceled || result.filePaths.length === 0) return null;

    const cwd = path.resolve(result.filePaths[0]);
    const home = os.homedir();
    const riskyPaths = ['/', '/tmp', '/var', '/etc', '/usr', '/System', '/Applications', home];
    if (riskyPaths.includes(cwd)) {
      dialog.showErrorBox(
        'Invalid directory',
        `"${cwd}" is too broad to use as a working directory. Please choose a specific project folder.`,
      );
      return null;
    }

    const session = sessionManager!.createSession(cwd);
    return sessionInfo(session);
  });

  ipcMain.on('session:active', (_event: IpcMainEvent, sessionId: string) => {
    notificationService.setActiveSession(sessionId, win.isFocused());
  });

  win.on('focus', () => {
    notificationService.setWindowFocused(true);
  });

  win.on('blur', () => {
    notificationService.setWindowFocused(false);
  });

  ipcMain.on('session:input', (_event: IpcMainEvent, sessionId: string, data: string) => {
    sessionManager?.write(sessionId, data);
  });

  ipcMain.on('session:resize', (_event: IpcMainEvent, sessionId: string, cols: number, rows: number) => {
    sessionManager?.resize(sessionId, cols, rows);
  });

  ipcMain.handle('session:kill', (_event: IpcMainInvokeEvent, sessionId: string) => {
    sessionManager?.killSession(sessionId);
  });

  ipcMain.handle('session:list', () => {
    return sessionManager!.getSessions().map(s => ({
      id: s.id, name: s.name, cwd: s.cwd, status: s.status, claudeSessionId: s.claudeSessionId,
    }));
  });

  ipcMain.handle('session:buffer', (_event: IpcMainInvokeEvent, sessionId: string) => {
    return sessionManager!.getBuffer(sessionId);
  });

  // A picker that only returns a path. Unlike session:create this spawns
  // nothing, so the riskyPaths guard does not apply — a task may legitimately
  // reference any directory.
  ipcMain.handle('dialog:pick-directory', async () => {
    // Nearly every repo lives here, so start there rather than wherever macOS
    // last left the picker. Omitted if the directory is missing, which makes
    // the dialog fall back to its own default.
    const projectsDir = path.join(os.homedir(), 'Documents', 'projects');
    const result = await dialog.showOpenDialog(win, {
      properties: ['openDirectory'],
      title: 'Choose a repository for this task',
      ...(fs.existsSync(projectsDir) ? { defaultPath: projectsDir } : {}),
    });
    if (result.canceled || result.filePaths.length === 0) return null;
    return path.resolve(result.filePaths[0]);
  });

  ipcMain.handle('open-url', (_event: IpcMainInvokeEvent, url: string) => {
    openInBrowser(url);
  });

  ipcMain.handle('session:correct-state', (_event: IpcMainInvokeEvent, sessionId: string, correctState: string) => {
    sessionManager!.correctState(sessionId, correctState as any);
  });

  ipcMain.handle('session:log-path', () => {
    return sessionManager!.getTransitionLogPath();
  });

  // Which of these conversation ids Claude can still resume. Checked before a restore prepares
  // anything, so a task whose transcripts are gone does not have its branches switched for nothing.
  ipcMain.handle('conversation:available', (_event: IpcMainInvokeEvent, ids: unknown): string[] => {
    if (!Array.isArray(ids)) return [];
    return ids.filter((id): id is string => isConversationId(id) && transcriptExists(id));
  });

  // Create session at a specific cwd (no directory picker)
  ipcMain.handle('session:create-at', (_event: IpcMainInvokeEvent, cwd: string, options?: CreateSessionOptions) => {
    if (!fs.existsSync(cwd)) return null;
    const session = sessionManager!.createSession(cwd, options);
    return sessionInfo(session);
  });

  // Synchronous git work: the main process is blocked for the duration (each fetch is capped at
  // 15s). Returns a union instead of throwing, because an Error crossing IPC loses its type.
  ipcMain.handle('worktree:create', (
    _event: IpcMainInvokeEvent, taskId: string, branch: string, repos: string[], existing: TaskWorktree[],
  ): { ok: true; worktrees: TaskWorktree[]; warnings: string[] } | { ok: false; error: string } => {
    try {
      const { worktrees, warnings } = createTaskWorktrees({
        repos, root: worktreeRoot(), taskId, branch, existing: existing ?? [],
      });
      return { ok: true, worktrees, warnings };
    } catch (err) {
      if (err instanceof WorktreeError) return { ok: false, error: err.message };
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  // Returns the worktrees that survived, with git's reason. Never forces and never deletes a
  // branch (removeTaskWorktrees guarantees both). If the call itself throws, every record is
  // reported as failed so the renderer keeps all of them rather than losing track of a tree.
  ipcMain.handle('worktree:remove', (
    _event: IpcMainInvokeEvent, worktrees: TaskWorktree[],
  ): Array<{ worktree: TaskWorktree; reason: string }> => {
    const list = Array.isArray(worktrees) ? worktrees : [];
    try {
      return removeTaskWorktrees(list);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      return list.map(worktree => ({ worktree, reason }));
    }
  });

  // The in-place path: branch the user's real checkouts. Synchronous like worktree:create, and
  // for the same reason — the git work blocks the main process and the renderer shows a notice
  // first. Returns a union rather than throwing, because an Error crossing IPC loses its type.
  ipcMain.handle('branch:checkout', (
    _event: IpcMainInvokeEvent, repos: string[], branch: string,
  ): { ok: true; switched: unknown[]; warnings: string[] } | { ok: false; error: string } => {
    try {
      const { switched, warnings } = checkoutTaskBranches({ repos: repos ?? [], branch });
      return { ok: true, switched, warnings };
    } catch (err) {
      if (err instanceof WorktreeError) return { ok: false, error: err.message };
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  ipcMain.handle('workspace:create', (
    _event: IpcMainInvokeEvent, taskId: string, branch: string, repos: string[],
  ): { ok: true; path: string; links: unknown[] } | { ok: false; error: string } => {
    try {
      const { path: wsPath, links } = createSymlinkWorkspace({
        repos: repos ?? [], root: workspaceRoot(), taskId, branch,
      });
      return { ok: true, path: wsPath, links };
    } catch (err) {
      if (err instanceof WorktreeError) return { ok: false, error: err.message };
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  // Never throws: a workspace that cannot be read is already gone as far as the task is concerned.
  ipcMain.handle('workspace:remove', (
    _event: IpcMainInvokeEvent, workspacePath: string,
  ): { removed: string[]; leftovers: string[] } => {
    if (!workspacePath) return { removed: [], leftovers: [] };
    try {
      return removeWorkspace(workspacePath);
    } catch {
      return { removed: [], leftovers: [workspacePath] };
    }
  });

  // State persistence
  statePath = path.join(userDataPath, STATE_FILE);

  ipcMain.handle('state:save', (_event: IpcMainInvokeEvent, state: string) => {
    lastKnownState = state;
    writeFileAtomic(statePath, state);
  });

  // --- Inbox: tasks other tools ask the app to create (see src/inbox.ts) ---
  //
  // Main only reads and retires files; the renderer owns the task list, so it creates the tasks,
  // saves, and only then has main delete the message — a crash in between imports it again, and
  // the ticket-key check turns that into a no-op. Scanning starts when the renderer says its
  // restore is done: a task added before then would be replaced by the restored list.
  const inbox = inboxDir();
  const inFlight = new Set<string>(); // sent to the renderer, not yet retired
  let inboxStarted = false;
  let scanTimer: NodeJS.Timeout | undefined;

  const scanAndSend = () => {
    const scan = scanInbox(inbox, Date.now());
    for (const file of scan.broken) finishInboxFile(inbox, file, 'rejected');
    if (scan.broken.length > 0 && !win.isDestroyed()) win.webContents.send('inbox:rejected', scan.broken);

    const fresh = scan.ready.filter(m => !inFlight.has(m.file));
    for (const m of fresh) inFlight.add(m.file);
    if (fresh.length > 0 && !win.isDestroyed()) win.webContents.send('inbox:tasks', fresh);

    if (scan.pending) scheduleScan(1000); // a file still being written; look again shortly
  };
  // Debounced: one write fires several watch events.
  const scheduleScan = (delayMs = 200) => {
    clearTimeout(scanTimer);
    scanTimer = setTimeout(scanAndSend, delayMs);
  };

  ipcMain.on('inbox:ready', () => {
    if (inboxStarted) return;
    inboxStarted = true;
    try {
      fs.mkdirSync(inbox, { recursive: true });
      fs.watch(inbox, () => scheduleScan());
    } catch { /* no watching; the launch scan below still runs */ }
    scanAndSend();
  });

  ipcMain.handle('inbox:finish', (_event: IpcMainInvokeEvent, file: unknown, outcome: unknown) => {
    if (typeof file !== 'string' || (outcome !== 'done' && outcome !== 'rejected')) return;
    finishInboxFile(inbox, file, outcome);
    inFlight.delete(file);
  });

  // Intercept window close before the window is destroyed so the renderer can
  // save current state first. app.on('before-quit') fires too late — the window
  // is already destroyed by the time it runs when the user clicks the close button.
  let readyToClose = false;
  win.on('close', (e) => {
    if (readyToClose) return;
    e.preventDefault();
    saveWindowState(userDataPath, win);
    win.webContents.send('app:save-and-quit');
  });

  ipcMain.on('app:quit-ready', () => {
    readyToClose = true;
    win.close();
  });

  ipcMain.handle('state:load', async () => {
    if (!fs.existsSync(statePath)) return null;

    const { response } = await dialog.showMessageBox(win, {
      type: 'question',
      buttons: ['Restore Sessions', 'Start Fresh'],
      defaultId: 0,
      cancelId: 1,
      title: 'Restore Previous Sessions',
      message: 'A previous session layout was found.',
      detail: 'Restore your previous sessions? Your tasks are kept either way.',
    });

    if (response !== 0) {
      // "Start Fresh" means fresh *sessions*. Tasks outlive their sessions, so
      // deleting the file here would silently discard the user's whole backlog.
      try {
        const kept = JSON.parse(fs.readFileSync(statePath, 'utf-8'));
        delete kept.layout;
        kept.sessions = [];
        const serialized = JSON.stringify(kept);
        fs.writeFileSync(statePath, serialized, 'utf-8');
        lastKnownState = serialized;
        return serialized;
      } catch {
        fs.unlinkSync(statePath);
        return null;
      }
    }

    try {
      return fs.readFileSync(statePath, 'utf-8');
    } catch {
      return null;
    }
  });
}

app.whenReady().then(() => {
  if (process.platform === 'darwin') {
    app.dock?.setIcon(path.join(__dirname, '..', 'assets', 'icon.png'));
  }
  createWindow();
});


app.on('window-all-closed', () => {
  if (sessionManager) sessionManager.killAll();
  app.quit();
});

// SIGINT/SIGTERM bypass Electron's quit flow — the async renderer save
// handshake can't run because the event loop may not keep processing IPC.
// Instead flush the last state the renderer pushed via scheduleSave (at most
// 500ms stale) and save the window bounds synchronously, then exit.
function handleSignal() {
  try {
    if (lastKnownState) fs.writeFileSync(statePath, lastKnownState, 'utf-8');
    if (mainWindow && !mainWindow.isDestroyed()) saveWindowState(userDataPath, mainWindow);
  } catch { /* ignore write errors on signal */ }
  process.exit(0);
}
process.on('SIGINT', handleSignal);
process.on('SIGTERM', handleSignal);
