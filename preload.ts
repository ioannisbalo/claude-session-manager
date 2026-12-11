import { contextBridge, ipcRenderer, webUtils } from 'electron';

contextBridge.exposeInMainWorld('api', {
  createSession: (): Promise<unknown> => ipcRenderer.invoke('session:create'),
  killSession: (id: string): Promise<void> => ipcRenderer.invoke('session:kill', id),
  restartSession: (id: string): Promise<string> => ipcRenderer.invoke('session:restart', id),
  restartAllSessions: (): Promise<unknown> => ipcRenderer.invoke('session:restart-all'),
  onSessionRestarted: (callback: (id: string) => void): void => {
    ipcRenderer.on('session:restarted', (_, id) => callback(id));
  },
  onRestartAllSessions: (callback: () => void): void => {
    ipcRenderer.on('restart-all-sessions', () => callback());
  },
  listSessions: (): Promise<unknown[]> => ipcRenderer.invoke('session:list'),
  getBuffer: (id: string): Promise<string> => ipcRenderer.invoke('session:buffer', id),

  setActiveSession: (id: string): void => ipcRenderer.send('session:active', id),
  sendInput: (id: string, data: string): void => ipcRenderer.send('session:input', id, data),
  resizeSession: (id: string, cols: number, rows: number): void =>
    ipcRenderer.send('session:resize', id, cols, rows),

  onOutput: (callback: (id: string, data: string) => void): void => {
    ipcRenderer.on('session:output', (_, id, data) => callback(id, data));
  },
  onStateChange: (callback: (id: string, state: string) => void): void => {
    ipcRenderer.on('session:state', (_, id, state) => callback(id, state));
  },
  onExit: (callback: (id: string, code: number) => void): void => {
    ipcRenderer.on('session:exit', (_, id, code) => callback(id, code));
  },
  onNewSession: (callback: () => void): void => {
    ipcRenderer.on('new-session', () => callback());
  },
  onSwitchSession: (callback: (id: string) => void): void => {
    ipcRenderer.on('switch-session', (_, id) => callback(id));
  },
  onNavSession: (callback: (direction: 'next' | 'prev') => void): void => {
    ipcRenderer.on('nav-session', (_, direction) => callback(direction));
  },

  pickDirectory: (): Promise<string | null> => ipcRenderer.invoke('dialog:pick-directory'),
  openUrl: (url: string): Promise<void> => ipcRenderer.invoke('open-url', url),
  correctState: (id: string, correctState: string): Promise<void> =>
    ipcRenderer.invoke('session:correct-state', id, correctState),
  getLogPath: (): Promise<string> => ipcRenderer.invoke('session:log-path'),

  createSessionAt: (cwd: string, options?: { continue?: boolean; resume?: string }): Promise<unknown> => ipcRenderer.invoke('session:create-at', cwd, options),
  availableConversations: (ids: string[]): Promise<string[]> => ipcRenderer.invoke('conversation:available', ids),
  createWorktrees: (taskId: string, branch: string, repos: string[], existing: unknown[]): Promise<unknown> =>
    ipcRenderer.invoke('worktree:create', taskId, branch, repos, existing),
  removeWorktrees: (worktrees: unknown[]): Promise<unknown> => ipcRenderer.invoke('worktree:remove', worktrees),
  checkoutBranches: (repos: string[], branch: string): Promise<unknown> =>
    ipcRenderer.invoke('branch:checkout', repos, branch),
  assembleWorkspace: (taskId: string, branch: string, repos: string[]): Promise<unknown> =>
    ipcRenderer.invoke('workspace:create', taskId, branch, repos),
  removeWorkspace: (workspacePath: string): Promise<unknown> =>
    ipcRenderer.invoke('workspace:remove', workspacePath),
  saveState: (state: string): Promise<void> => ipcRenderer.invoke('state:save', state),
  inboxReady: (): void => ipcRenderer.send('inbox:ready'),
  finishInboxFile: (file: string, outcome: 'done' | 'rejected'): Promise<void> =>
    ipcRenderer.invoke('inbox:finish', file, outcome),
  onInboxTasks: (callback: (messages: Array<{ file: string; raw: unknown }>) => void): void => {
    ipcRenderer.on('inbox:tasks', (_, messages) => callback(messages));
  },
  onInboxRejected: (callback: (files: string[]) => void): void => {
    ipcRenderer.on('inbox:rejected', (_, files) => callback(files));
  },
  loadState: (): Promise<string | null> => ipcRenderer.invoke('state:load'),
  getPathForFile: (file: File): string => webUtils.getPathForFile(file),
  onSaveAndQuit: (callback: () => Promise<void>): void => {
    ipcRenderer.on('app:save-and-quit', async () => {
      await callback();
      ipcRenderer.send('app:quit-ready');
    });
  },
});
