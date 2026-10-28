// Main-process only: never import this from src/renderer/ or src/app-state-logic.ts.
//
// Branch work in the user's REAL checkout. This is the only destructive operation in the task
// design — a worktree is purely additive, but switching a branch touches the directory the user
// has open in an IDE, with a venv, local secrets and possibly running containers in it.
//
// So: every repo is checked before any repo is touched, nothing is ever forced, and nothing is
// stashed on the user's behalf. A refusal leaves every repo exactly as it was.
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { WorktreeError, isGitRepo, validateRepo, resolveBaseRef, fetchRepo, branchExists } from './worktree';

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function gitMessage(err: unknown): string {
  const e = err as { stderr?: Buffer | string; message?: string };
  return e.stderr?.toString().trim() || e.message || String(err);
}

export interface RepoState {
  repo: string;
  /** null when HEAD is detached. */
  branch: string | null;
  /** No staged or unstaged changes to TRACKED files. Untracked files do not count — see below. */
  clean: boolean;
  /** 'rebase' | 'merge' | 'cherry-pick' | 'bisect', or null. */
  inProgress: string | null;
}

/**
 * Untracked files are deliberately ignored. Files git ignores are invisible here anyway, which is
 * exactly what lets .venv, .idea and .db-secret survive a switch; a genuinely untracked scratch
 * file carries across a switch without harm. Blocking on them would mean never being able to
 * branch in a real working repository.
 */
export function repoState(repoPath: string): RepoState {
  const branch = (() => {
    try { return git(repoPath, ['symbolic-ref', '--short', '--quiet', 'HEAD']).trim() || null; }
    catch { return null; }
  })();

  const clean = git(repoPath, ['status', '--porcelain', '--untracked-files=no']).trim() === '';

  return { repo: repoPath, branch, clean, inProgress: inProgressOperation(repoPath) };
}

function inProgressOperation(repoPath: string): string | null {
  const gitPath = (name: string): string | null => {
    try { return git(repoPath, ['rev-parse', '--git-path', name]).trim(); } catch { return null; }
  };
  const checks: Array<[string, string]> = [
    ['rebase-merge', 'rebase'],
    ['rebase-apply', 'rebase'],
    ['MERGE_HEAD', 'merge'],
    ['CHERRY_PICK_HEAD', 'cherry-pick'],
    ['BISECT_LOG', 'bisect'],
  ];
  for (const [file, label] of checks) {
    const p = gitPath(file);
    // --git-path returns a path relative to the repo when it is inside it.
    if (p && fs.existsSync(path.resolve(repoPath, p))) return label;
  }
  return null;
}

export interface Blocker {
  repo: string;
  reason: string;
}

/**
 * The pre-pass. Returns every reason the in-place switch must not run, over ALL repos, so the
 * user sees the whole problem at once rather than fixing one repo and hitting the next.
 */
export function checkRepos(repos: string[]): Blocker[] {
  const blockers: Blocker[] = [];

  for (const repo of repos) {
    if (!repo || !isGitRepo(repo)) {
      blockers.push({ repo, reason: 'not a git repository' });
      continue;
    }
    try {
      validateRepo(repo);
    } catch {
      blockers.push({ repo, reason: 'not the top level of a git repository' });
      continue;
    }

    let state: RepoState;
    try {
      state = repoState(repo);
    } catch (err) {
      blockers.push({ repo, reason: gitMessage(err) });
      continue;
    }

    if (state.inProgress !== null) {
      blockers.push({ repo, reason: `a ${state.inProgress} is in progress — finish or abort it first` });
    } else if (state.branch === null) {
      blockers.push({ repo, reason: 'HEAD is detached — switching would lose your place' });
    } else if (!state.clean) {
      blockers.push({ repo, reason: `uncommitted changes on ${state.branch} — commit or stash them first` });
    }
  }

  return blockers;
}

export interface Switched {
  repo: string;
  from: string;
  to: string;
  /** True when this call created the branch rather than switching to an existing one. */
  created: boolean;
  /** The commit a created branch started at, so rollback can tell "untouched" from "has work". */
  baseTip?: string;
}

export interface CheckoutResult {
  switched: Switched[];
  /** Non-fatal: a fetch that could not reach the network. */
  warnings: string[];
}

/**
 * Put every repo on `branch`, creating it from origin/HEAD where it does not exist.
 *
 * All-or-nothing. The pre-pass runs over every repo first and throws before anything is touched.
 * If a switch then fails anyway — git refusing because the branch is checked out in another
 * worktree is the case that actually happens — every repo already switched is put back on the
 * branch it was on, and the error names the repo that failed.
 */
export function checkoutTaskBranches(opts: { repos: string[]; branch: string }): CheckoutResult {
  const { repos, branch } = opts;

  if (repos.length === 0) {
    throw new WorktreeError('No repositories on this task, so there was nothing to branch.', '');
  }

  const blockers = checkRepos(repos);
  if (blockers.length > 0) {
    throw new WorktreeError(
      blockers.map(b => `${b.repo}: ${b.reason}`).join('\n'),
      blockers[0].repo,
    );
  }

  const switched: Switched[] = [];
  const warnings: string[] = [];

  try {
    for (const repo of repos) {
      const from = repoState(repo).branch!;
      if (from === branch) continue; // already there; nothing to undo later either

      const warning = fetchRepo(repo);
      if (warning) warnings.push(warning);

      const exists = branchExists(repo, branch);
      const args = exists ? ['checkout', branch] : ['checkout', '-b', branch, resolveBaseRef(repo)];
      try {
        git(repo, args);
      } catch (err) {
        throw new WorktreeError(`${repo}: ${gitMessage(err)}`, repo);
      }
      // A branch this call just created sits exactly on its base, so HEAD is the base tip.
      // Reading it here rather than resolving origin/HEAD a second time keeps every failure
      // inside the wrapper above, where it becomes a WorktreeError naming the repo.
      const baseTip = exists ? undefined : git(repo, ['rev-parse', 'HEAD']).trim();
      switched.push({ repo, from, to: branch, created: !exists, baseTip });
    }
  } catch (err) {
    rollback(switched);
    throw err;
  }

  return { switched, warnings };
}

/**
 * Put each repo back on the branch it was on, and delete a branch this call created whose tip is
 * still the commit it was cut from — the same tip-equals-base rule the worktree path uses, so a
 * branch that somehow gained a commit is never destroyed. The comparison is against baseTip, not
 * against the branch the user was on: a branch cut from origin/HEAD does not start at their HEAD.
 */
function rollback(switched: Switched[]): void {
  for (const s of [...switched].reverse()) {
    try {
      git(s.repo, ['checkout', s.from]);
      if (s.created && s.baseTip && git(s.repo, ['rev-parse', s.to]).trim() === s.baseTip) {
        git(s.repo, ['branch', '-D', s.to]);
      }
    } catch { /* best effort: the thrown error names the real failure */ }
  }
}
