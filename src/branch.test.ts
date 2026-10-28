import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { WorktreeError } from './worktree';
import { repoState, checkRepos, checkoutTaskBranches } from './branch';

let tmp: string;

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'branch-test-')));
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    'git',
    ['-c', 'user.email=test@example.com', '-c', 'user.name=Test', '-c', 'commit.gpgsign=false', ...args],
    { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  );
}

/** A clone with one commit, so origin/HEAD is set the way a real clone has it. */
function makeRepo(name: string): string {
  const origin = path.join(tmp, `${name}-origin`);
  fs.mkdirSync(origin, { recursive: true });
  git(origin, 'init');
  fs.writeFileSync(path.join(origin, 'README.md'), 'hello');
  git(origin, 'add', '.');
  git(origin, 'commit', '-m', 'init');
  const clone = path.join(tmp, name);
  git(tmp, 'clone', origin, clone);
  return clone;
}

const branchOf = (repo: string): string => git(repo, 'rev-parse', '--abbrev-ref', 'HEAD').trim();
const hasBranch = (repo: string, b: string): boolean =>
  git(repo, 'branch', '--list', b).trim() !== '';

describe('repoState', () => {
  it('reports the current branch of a clean repo', () => {
    const repo = makeRepo('a');
    expect(repoState(repo)).toMatchObject({ clean: true, inProgress: null });
    expect(repoState(repo).branch).toBe(branchOf(repo));
  });

  it('reports a modified tracked file as not clean', () => {
    const repo = makeRepo('a');
    fs.writeFileSync(path.join(repo, 'README.md'), 'changed');
    expect(repoState(repo).clean).toBe(false);
  });

  it('reports a staged change as not clean', () => {
    const repo = makeRepo('a');
    fs.writeFileSync(path.join(repo, 'new.txt'), 'x');
    git(repo, 'add', 'new.txt');
    expect(repoState(repo).clean).toBe(false);
  });

  it('still counts as clean with untracked files present', () => {
    const repo = makeRepo('a');
    fs.writeFileSync(path.join(repo, 'scratch.py'), 'notes');
    expect(repoState(repo).clean).toBe(true);
  });

  it('still counts as clean with an ignored venv and IDE config present', () => {
    const repo = makeRepo('a');
    fs.writeFileSync(path.join(repo, '.gitignore'), '.venv/\n.idea/\n');
    git(repo, 'add', '.gitignore');
    git(repo, 'commit', '-m', 'ignore');
    fs.mkdirSync(path.join(repo, '.venv'));
    fs.writeFileSync(path.join(repo, '.venv', 'pyvenv.cfg'), 'x');
    fs.mkdirSync(path.join(repo, '.idea'));

    // This is the whole point of branching in place: the configured project survives.
    expect(repoState(repo).clean).toBe(true);
  });

  it('reports a detached HEAD as a null branch', () => {
    const repo = makeRepo('a');
    git(repo, 'checkout', '--detach');
    expect(repoState(repo).branch).toBeNull();
  });

  it('reports a merge in progress', () => {
    const repo = makeRepo('a');
    const base = branchOf(repo);
    git(repo, 'checkout', '-b', 'side');
    fs.writeFileSync(path.join(repo, 'README.md'), 'side');
    git(repo, 'commit', '-am', 'side');
    git(repo, 'checkout', base);
    fs.writeFileSync(path.join(repo, 'README.md'), 'main');
    git(repo, 'commit', '-am', 'main');
    try { git(repo, 'merge', 'side'); } catch { /* conflict is the point */ }

    expect(repoState(repo).inProgress).toBe('merge');
  });
});

describe('checkRepos', () => {
  it('passes a clean repo', () => {
    expect(checkRepos([makeRepo('a')])).toEqual([]);
  });

  it('blocks a dirty repo and names the branch to look at', () => {
    const repo = makeRepo('a');
    fs.writeFileSync(path.join(repo, 'README.md'), 'changed');

    const blockers = checkRepos([repo]);

    expect(blockers).toHaveLength(1);
    expect(blockers[0].reason).toMatch(/uncommitted changes on .+ — commit or stash/);
  });

  it('blocks a detached HEAD', () => {
    const repo = makeRepo('a');
    git(repo, 'checkout', '--detach');
    expect(checkRepos([repo])[0].reason).toMatch(/detached/);
  });

  it('blocks a path that is not a git repository', () => {
    const plain = path.join(tmp, 'plain');
    fs.mkdirSync(plain);
    expect(checkRepos([plain])[0].reason).toBe('not a git repository');
  });

  it('reports every bad repo at once, not just the first', () => {
    const clean = makeRepo('clean');
    const dirty = makeRepo('dirty');
    fs.writeFileSync(path.join(dirty, 'README.md'), 'changed');
    const plain = path.join(tmp, 'plain');
    fs.mkdirSync(plain);

    const blockers = checkRepos([clean, dirty, plain]);

    expect(blockers.map(b => b.repo)).toEqual([dirty, plain]);
  });
});

describe('checkoutTaskBranches', () => {
  it('creates the branch from origin/HEAD in every repo', () => {
    const a = makeRepo('a');
    const b = makeRepo('b');

    const result = checkoutTaskBranches({ repos: [a, b], branch: 'BLOC-1-thing' });

    expect(branchOf(a)).toBe('BLOC-1-thing');
    expect(branchOf(b)).toBe('BLOC-1-thing');
    expect(result.switched.every(s => s.created)).toBe(true);
  });

  it('switches to the branch when it already exists, keeping its commits', () => {
    const a = makeRepo('a');
    git(a, 'checkout', '-b', 'BLOC-1-thing');
    fs.writeFileSync(path.join(a, 'work.txt'), 'earlier work');
    git(a, 'add', '.');
    git(a, 'commit', '-m', 'earlier work');
    const tip = git(a, 'rev-parse', 'HEAD').trim();
    git(a, 'checkout', '-');

    const result = checkoutTaskBranches({ repos: [a], branch: 'BLOC-1-thing' });

    expect(branchOf(a)).toBe('BLOC-1-thing');
    expect(git(a, 'rev-parse', 'HEAD').trim()).toBe(tip);
    expect(result.switched[0].created).toBe(false);
  });

  it('leaves an ignored venv in place across the switch', () => {
    const a = makeRepo('a');
    fs.writeFileSync(path.join(a, '.gitignore'), '.venv/\n');
    git(a, 'add', '.'); git(a, 'commit', '-m', 'ignore');
    fs.mkdirSync(path.join(a, '.venv'));
    fs.writeFileSync(path.join(a, '.venv', 'marker'), 'configured');

    checkoutTaskBranches({ repos: [a], branch: 'BLOC-1-thing' });

    expect(fs.readFileSync(path.join(a, '.venv', 'marker'), 'utf8')).toBe('configured');
  });

  it('is a no-op for a repo already on the branch', () => {
    const a = makeRepo('a');
    checkoutTaskBranches({ repos: [a], branch: 'BLOC-1-thing' });

    const again = checkoutTaskBranches({ repos: [a], branch: 'BLOC-1-thing' });

    expect(again.switched).toEqual([]);
    expect(branchOf(a)).toBe('BLOC-1-thing');
  });

  it('touches nothing when any repo fails the pre-pass', () => {
    const clean = makeRepo('clean');
    const dirty = makeRepo('dirty');
    fs.writeFileSync(path.join(dirty, 'README.md'), 'changed');
    const before = branchOf(clean);

    expect(() => checkoutTaskBranches({ repos: [clean, dirty], branch: 'BLOC-1-thing' }))
      .toThrow(WorktreeError);

    // The pre-pass runs over every repo BEFORE any repo is touched.
    expect(branchOf(clean)).toBe(before);
    expect(hasBranch(clean, 'BLOC-1-thing')).toBe(false);
  });

  it('rolls the earlier repos back when a later one fails mid-run', () => {
    const a = makeRepo('a');
    const b = makeRepo('b');
    const beforeA = branchOf(a);
    // b passes the pre-pass, then fails at checkout: its origin is gone, so there is no base.
    fs.rmSync(path.join(tmp, 'b-origin'), { recursive: true, force: true });
    git(b, 'update-ref', '-d', 'refs/remotes/origin/HEAD');

    expect(() => checkoutTaskBranches({ repos: [a, b], branch: 'BLOC-1-thing' }))
      .toThrow(WorktreeError);

    expect(branchOf(a)).toBe(beforeA);
    expect(hasBranch(a, 'BLOC-1-thing')).toBe(false);
  });

  it('rollback keeps a branch that already existed, deleting only what it created', () => {
    const a = makeRepo('a');
    git(a, 'branch', 'BLOC-1-thing');
    const b = makeRepo('b');
    fs.rmSync(path.join(tmp, 'b-origin'), { recursive: true, force: true });
    git(b, 'update-ref', '-d', 'refs/remotes/origin/HEAD');

    expect(() => checkoutTaskBranches({ repos: [a, b], branch: 'BLOC-1-thing' }))
      .toThrow(WorktreeError);

    // a's branch was not this call's to delete.
    expect(hasBranch(a, 'BLOC-1-thing')).toBe(true);
  });

  it('refuses when the branch is checked out in another worktree, and rolls back', () => {
    const a = makeRepo('a');
    const b = makeRepo('b');
    const beforeA = branchOf(a);
    // The case that actually happens: the same task already has a worktree on this branch.
    git(b, 'worktree', 'add', path.join(tmp, 'b-wt'), '-b', 'BLOC-1-thing');

    expect(() => checkoutTaskBranches({ repos: [a, b], branch: 'BLOC-1-thing' }))
      .toThrow(/already used by worktree|already checked out/);

    expect(branchOf(a)).toBe(beforeA);
    expect(hasBranch(a, 'BLOC-1-thing')).toBe(false);
  });

  it('refuses an empty repo list rather than silently doing nothing', () => {
    expect(() => checkoutTaskBranches({ repos: [], branch: 'BLOC-1-thing' })).toThrow(WorktreeError);
  });
});
