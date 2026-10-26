// Main-process only: never import this from src/renderer/ or src/app-state-logic.ts.
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

export class WorktreeError extends Error {
  constructor(message: string, readonly repo: string) {
    super(message);
    this.name = 'WorktreeError';
  }
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

/** git's own stderr when available, otherwise the error message. */
function gitMessage(err: unknown): string {
  const e = err as { stderr?: Buffer | string; message?: string };
  const stderr = e.stderr?.toString().trim();
  return stderr || e.message || String(err);
}

export function isGitRepo(repoPath: string): boolean {
  try {
    return git(repoPath, ['rev-parse', '--is-inside-work-tree']).trim() === 'true';
  } catch {
    return false;
  }
}

export function resolveBaseRef(repoPath: string): string {
  try {
    return git(repoPath, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']).trim();
  } catch {
    throw new WorktreeError(
      `${repoPath}: origin/HEAD is not set. Run "git remote set-head origin -a" in that repository.`,
      repoPath,
    );
  }
}

export const FETCH_TIMEOUT_MS = 15000;

/** Returns a warning when the fetch failed, null on success. Never throws. */
export function fetchRepo(repoPath: string): string | null {
  try {
    // execFileSync blocks the Electron main process, so bound it and never prompt.
    execFileSync('git', ['fetch', '--quiet', 'origin'], {
      cwd: repoPath,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: FETCH_TIMEOUT_MS,
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: '0',
        GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND ?? 'ssh -o BatchMode=yes',
      },
    });
    return null;
  } catch (err) {
    return `Could not fetch ${repoPath}: ${gitMessage(err)}`;
  }
}

export function branchExists(repoPath: string, branch: string): boolean {
  try {
    git(repoPath, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]);
    return true;
  } catch {
    return false;
  }
}

/** baseRef === null attaches to an existing branch instead of creating one. */
export function addWorktree(repoPath: string, worktreePath: string, branch: string, baseRef: string | null): void {
  const args = baseRef === null
    ? ['worktree', 'add', worktreePath, branch]
    : ['worktree', 'add', '--no-track', '-b', branch, worktreePath, baseRef];
  try {
    git(repoPath, args);
  } catch (err) {
    throw new WorktreeError(gitMessage(err), repoPath);
  }
}

/**
 * Never forces: git refuses a worktree with uncommitted changes, and that message is surfaced.
 * Runs from the repo, which exists even when the worktree directory was deleted by hand;
 * in that case the stale registration is pruned instead.
 */
export function removeWorktree(repoPath: string, worktreePath: string): void {
  if (!repoPath || !worktreePath) {
    throw new WorktreeError(
      `Invalid worktree record (repo: "${repoPath}", path: "${worktreePath}")`,
      repoPath,
    );
  }
  try {
    if (!fs.existsSync(worktreePath)) {
      git(repoPath, ['worktree', 'prune']);
      return;
    }
    git(repoPath, ['worktree', 'remove', worktreePath]);
  } catch (err) {
    throw new WorktreeError(gitMessage(err), repoPath);
  }
}

export function worktreeRoot(): string {
  return path.join(os.homedir(), '.claude-session-manager', 'worktrees');
}

export function repoWorktreePath(root: string, taskId: string, branch: string, repoPath: string): string {
  return path.join(root, `${taskId}-${branch}`, path.basename(repoPath));
}
