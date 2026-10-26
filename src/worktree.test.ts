import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  WorktreeError,
  isGitRepo,
  resolveBaseRef,
  fetchRepo,
  FETCH_TIMEOUT_MS,
  branchExists,
  addWorktree,
  removeWorktree,
  worktreeRoot,
  repoWorktreePath,
} from './worktree';

let tmp: string;

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'worktree-test-')));
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): void {
  execFileSync(
    'git',
    ['-c', 'user.email=test@example.com', '-c', 'user.name=Test', '-c', 'commit.gpgsign=false', ...args],
    { cwd, stdio: 'pipe' },
  );
}

/** A clone with one commit, so origin/HEAD is set the way a real clone has it. */
function makeRepo(name: string): string {
  const origin = path.join(tmp, `${name}-origin`);
  fs.mkdirSync(origin);
  git(origin, 'init');
  fs.writeFileSync(path.join(origin, 'README.md'), 'hello');
  git(origin, 'add', '.');
  git(origin, 'commit', '-m', 'init');
  const clone = path.join(tmp, name);
  git(tmp, 'clone', origin, clone);
  return clone;
}

describe('worktree primitives', () => {
  it('resolves the base ref from origin/HEAD', () => {
    expect(resolveBaseRef(makeRepo('a'))).toMatch(/^origin\/(master|main)$/);
  });

  it('throws naming the repair when origin/HEAD is unset', () => {
    const repo = makeRepo('b');
    execFileSync('git', ['remote', 'set-head', 'origin', '-d'], { cwd: repo });
    expect(() => resolveBaseRef(repo)).toThrow(/set-head/);
  });

  it('creates a worktree on a new branch from the base ref', () => {
    const repo = makeRepo('c');
    const wt = path.join(tmp, 'wt-c');
    addWorktree(repo, wt, 'feature-x', resolveBaseRef(repo));
    expect(fs.existsSync(path.join(wt, '.git'))).toBe(true);
    expect(branchExists(repo, 'feature-x')).toBe(true);
    expect(() =>
      execFileSync('git', ['rev-parse', '--abbrev-ref', 'feature-x@{upstream}'], { cwd: repo, stdio: 'pipe' }),
    ).toThrow();
  });

  it('attaches to an existing branch when baseRef is null', () => {
    const repo = makeRepo('d');
    execFileSync('git', ['branch', 'feature-y'], { cwd: repo });
    const wt = path.join(tmp, 'wt-d');
    addWorktree(repo, wt, 'feature-y', null);
    expect(fs.existsSync(wt)).toBe(true);
  });

  it('removes a clean worktree', () => {
    const repo = makeRepo('e');
    const wt = path.join(tmp, 'wt-e');
    addWorktree(repo, wt, 'feature-w', resolveBaseRef(repo));
    removeWorktree(repo, wt);
    expect(fs.existsSync(wt)).toBe(false);
    expect(branchExists(repo, 'feature-w')).toBe(true);
  });

  it('refuses to remove a worktree with uncommitted changes', () => {
    const repo = makeRepo('f');
    const wt = path.join(tmp, 'wt-f');
    addWorktree(repo, wt, 'feature-z', resolveBaseRef(repo));
    fs.writeFileSync(path.join(wt, 'dirty.txt'), 'uncommitted');
    expect(() => removeWorktree(repo, wt)).toThrow(WorktreeError);
    expect(fs.existsSync(wt)).toBe(true);
  });

  it('removes a worktree whose directory was deleted by hand, and the path is reusable', () => {
    const repo = makeRepo('m');
    const wt = path.join(tmp, 'wt-m');
    addWorktree(repo, wt, 'feature-m', resolveBaseRef(repo));
    fs.rmSync(wt, { recursive: true, force: true });
    removeWorktree(repo, wt);
    const list = execFileSync('git', ['worktree', 'list'], { cwd: repo, encoding: 'utf8' });
    expect(list).not.toContain(wt);
    addWorktree(repo, wt, 'feature-m2', resolveBaseRef(repo));
    expect(fs.existsSync(path.join(wt, '.git'))).toBe(true);
  });

  it('rejects an empty worktree record', () => {
    const repo = makeRepo('n');
    expect(() => removeWorktree(repo, '')).toThrow(WorktreeError);
    expect(() => removeWorktree('', '')).toThrow(WorktreeError);
  });

  it('reports a path that is not a git repository', () => {
    expect(isGitRepo(tmp)).toBe(false);
    expect(isGitRepo(path.join(tmp, 'missing'))).toBe(false);
  });

  it('reports a git repository', () => {
    expect(isGitRepo(makeRepo('g'))).toBe(true);
  });

  it('handles repo paths containing spaces', () => {
    const repo = makeRepo('with space');
    const wt = path.join(tmp, 'wt space');
    addWorktree(repo, wt, 'feature-s', resolveBaseRef(repo));
    expect(fs.existsSync(wt)).toBe(true);
  });

  it('fetchRepo returns null on success and a warning on failure, never throwing', () => {
    const repo = makeRepo('h');
    expect(fetchRepo(repo)).toBeNull();
    execFileSync('git', ['remote', 'set-url', 'origin', path.join(tmp, 'nowhere')], { cwd: repo });
    expect(fetchRepo(repo)).toEqual(expect.any(String));
    expect(fetchRepo(path.join(tmp, 'missing'))).toEqual(expect.any(String));
  });

  it('fetchRepo returns a warning promptly for an unreachable remote', () => {
    const repo = makeRepo('j');
    execFileSync('git', ['remote', 'set-url', 'origin', 'http://127.0.0.1:1/x.git'], { cwd: repo });
    const start = Date.now();
    expect(fetchRepo(repo)).toEqual(expect.any(String));
    expect(Date.now() - start).toBeLessThan(FETCH_TIMEOUT_MS / 2);
  });

  it('branchExists is false for an unknown branch', () => {
    expect(branchExists(makeRepo('i'), 'nope')).toBe(false);
  });

  it('builds the worktree path as <root>/<task-id>-<branch>/<repo-name>', () => {
    expect(repoWorktreePath('/r', 'task-7', 'BLOC-1-fix', '/Users/me/projects/blockchain/api'))
      .toBe('/r/task-7-BLOC-1-fix/api');
  });

  it('roots worktrees under the home directory', () => {
    expect(worktreeRoot()).toBe(path.join(os.homedir(), '.claude-session-manager', 'worktrees'));
  });
});
