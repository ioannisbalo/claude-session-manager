// Main-process only: never import this from src/renderer/ or src/app-state-logic.ts.
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { TaskWorktree } from './app-state-logic';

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
 * in that case the stale registration is pruned instead. A repo that is itself gone is
 * reported by name, because every git call from it would otherwise be a bare ENOENT.
 */
export function removeWorktree(repoPath: string, worktreePath: string): void {
  if (!repoPath || !worktreePath) {
    throw new WorktreeError(
      `Invalid worktree record (repo: "${repoPath}", path: "${worktreePath}")`,
      repoPath,
    );
  }
  if (!fs.existsSync(repoPath)) {
    throw new WorktreeError(
      `${repoPath}: the repository is gone (moved or deleted), so its worktree at ${worktreePath} cannot be removed from it. Restore the repository, or delete ${worktreePath} by hand.`,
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

/** dirName defaults to the repo's basename; createTaskWorktrees passes a disambiguated one. */
export function repoWorktreePath(
  root: string, taskId: string, branch: string, repoPath: string, dirName: string = path.basename(repoPath),
): string {
  return path.join(root, `${taskId}-${branch}`, dirName);
}

/**
 * Basename when unique within the task. Repos sharing a basename get as many parent directory
 * names as it takes ("blockchain-api", then "dev-bitpanda-api") for every name to be distinct;
 * a numeric suffix is the final fallback so this always terminates. Callers must have rejected
 * the same repo listed twice first, since that can never be told apart.
 */
export function repoDirNames(repos: string[]): Map<string, string> {
  const counts = new Map<string, number>();
  for (const r of repos) counts.set(path.basename(r), (counts.get(path.basename(r)) ?? 0) + 1);
  const nameAt = (r: string, levels: number): string => {
    const base = path.basename(r);
    if (counts.get(base)! <= 1) return base;
    const parents = path.dirname(path.resolve(r)).split(path.sep).filter(Boolean);
    return [...parents.slice(-levels), base].join('-');
  };
  for (let levels = 1; levels <= 16; levels++) {
    const names = new Map(repos.map(r => [r, nameAt(r, levels)] as const));
    if (new Set(names.values()).size === repos.length) return names;
  }
  const names = new Map<string, string>();
  const used = new Set<string>();
  for (const r of repos) {
    let name = nameAt(r, 16);
    for (let n = 2; used.has(name); n++) name = `${nameAt(r, 16)}-${n}`;
    used.add(name);
    names.set(r, name);
  }
  return names;
}

/** rmdir that only ever succeeds on an empty directory. */
function removeIfEmpty(dir: string): void {
  try { fs.rmdirSync(dir); } catch { /* not empty, or already gone */ }
}

/** The repository's top-level directory, or null when repoPath is not inside one. */
function repoToplevel(repoPath: string): string | null {
  try {
    return fs.realpathSync(git(repoPath, ['rev-parse', '--show-toplevel']).trim());
  } catch {
    return null;
  }
}

export function validateRepo(repoPath: string): void {
  if (!repoPath || !isGitRepo(repoPath)) {
    throw new WorktreeError(`${repoPath}: not a git repository`, repoPath);
  }
  // isGitRepo is also true inside a subdirectory, whose worktree would be the whole repo.
  if (repoToplevel(repoPath) !== fs.realpathSync(repoPath)) {
    throw new WorktreeError(`${repoPath}: not the top level of a git repository`, repoPath);
  }
}

/**
 * All-or-nothing: either every repo gets a worktree on `branch`, or the ones created in this
 * call are removed and a WorktreeError is thrown. A worktree in `existing` is never removed here —
 * only its registration, and only when its directory is already gone — and a branch is deleted
 * only for worktrees this call created on a new branch whose tip still equals its base.
 */
export function createTaskWorktrees(opts: {
  repos: string[];
  root: string;
  taskId: string;
  branch: string;
  existing: TaskWorktree[];
}): { worktrees: TaskWorktree[]; warnings: string[] } {
  const { repos, root, taskId, branch, existing } = opts;

  // Everything that needs no network happens before any repo is touched.
  repos.forEach(validateRepo);
  const real = repos.map(r => fs.realpathSync(r));
  real.forEach((rp, i) => {
    const first = real.indexOf(rp);
    if (first !== i) {
      throw new WorktreeError(`${repos[i]} is listed more than once (also as ${repos[first]})`, repos[i]);
    }
  });
  const dirNames = repoDirNames(repos);
  const targets = new Map(repos.map(r => [r, repoWorktreePath(root, taskId, branch, r, dirNames.get(r))] as const));

  const worktrees: TaskWorktree[] = [];
  const created: Array<TaskWorktree & { baseRef: string | null }> = [];
  const warnings: string[] = [];

  /** Never throws; returns what it could not clean up so the caller can say so. */
  const rollback = (): string[] => {
    const leftovers: string[] = [];
    for (const wt of created.reverse()) {
      try {
        removeWorktree(wt.repo, wt.path);
      } catch (err) {
        leftovers.push(`${wt.path}: ${err instanceof Error ? err.message : String(err)}`);
      }
      removeIfEmpty(path.dirname(wt.path));
      // Only a branch this attempt created, and only when its tip is still exactly its base:
      // then it holds nothing and -D loses nothing. (-d compares against the checked-out HEAD,
      // which is the wrong reference.) Anything else, or any doubt, leaves the branch.
      // Normal removal never deletes branches; this is rollback alone.
      if (wt.baseRef !== null) {
        try {
          if (git(wt.repo, ['rev-parse', wt.branch]).trim() === git(wt.repo, ['rev-parse', wt.baseRef]).trim()) {
            git(wt.repo, ['branch', '-D', wt.branch]);
          }
        } catch { /* leave it */ }
      }
    }
    return leftovers;
  };

  try {
    for (const repo of repos) {
      const record = existing.find(w => w.repo === repo && w.branch === branch);
      // The recorded path wins over the computed one: directory names are disambiguated from
      // the *current* repo list, so adding a repo that shares a basename renames the directory
      // an earlier call already created. Recomputing would ignore the record and ask git for a
      // second worktree on the same branch, which it refuses forever.
      const target = record?.path ?? targets.get(repo)!;

      if (fs.existsSync(target)) {
        if (record) {
          worktrees.push(record); // a restart: nothing to create, nothing to fetch
          continue;
        }
        throw new WorktreeError(`${target} already exists and is not a worktree of this task`, repo);
      }

      // The directory is gone but git may still have it registered — deleting it in Finder does
      // not deregister it, and `worktree add` then refuses the path. removeWorktree prunes it.
      if (record) {
        try {
          removeWorktree(repo, record.path);
        } catch { /* nothing registered, or nothing to prune: the add below is the real test */ }
      }

      const warning = fetchRepo(repo);
      if (warning) warnings.push(warning);

      // Reuse when the branch is already there, whether or not this task has a record of it.
      // Task-level collision (two titles yielding one branch name) is the renderer's check,
      // made against the task list before any git runs; here an existing branch is either this
      // task reattaching, or a branch git created just before a previous attempt failed. If it
      // is checked out in another worktree of this repo, `worktree add` refuses and says where.
      // resolveBaseRef is only consulted when a branch actually has to be created: it throws on
      // an unset origin/HEAD, which must not block a task that is merely reattaching.
      const from: string | null = branchExists(repo, branch) ? null : resolveBaseRef(repo);

      addWorktree(repo, target, branch, from);
      const wt = { repo, path: target, branch };
      created.push({ ...wt, baseRef: from });
      worktrees.push(wt);
    }
  } catch (err) {
    const leftovers = rollback();
    if (leftovers.length > 0 && err instanceof Error) {
      err.message += `; could not clean up: ${leftovers.join('; ')}`;
    }
    throw err;
  }
  return { worktrees, warnings };
}

/** Returns the worktrees that could not be removed; a dirty tree is a report, not a failure. */
export function removeTaskWorktrees(
  worktrees: TaskWorktree[],
): Array<{ worktree: TaskWorktree; reason: string }> {
  const failed: Array<{ worktree: TaskWorktree; reason: string }> = [];
  for (const worktree of worktrees) {
    try {
      removeWorktree(worktree.repo, worktree.path); // rejects empty records itself
    } catch (err) {
      failed.push({ worktree, reason: err instanceof Error ? err.message : String(err) });
    }
    if (worktree.path) removeIfEmpty(path.dirname(worktree.path)); // the task directory, once empty
  }
  return failed;
}
