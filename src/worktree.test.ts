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
  createTaskWorktrees,
  removeTaskWorktrees,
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

describe('task worktrees', () => {
  it('creates a worktree per repo on one shared branch', () => {
    const repos = [makeRepo('m1'), makeRepo('m2')];
    const { worktrees } = createTaskWorktrees({ repos, root: tmp, taskId: 'task-1', branch: 'shared-x', existing: [] });
    expect(worktrees).toHaveLength(2);
    expect(worktrees.every(w => w.branch === 'shared-x')).toBe(true);
    expect(worktrees.every(w => fs.existsSync(w.path))).toBe(true);
  });

  it('warns but still creates when the fetch fails', () => {
    const repo = makeRepo('offline');
    // Point origin at nothing so fetch fails while origin/HEAD stays resolvable.
    execFileSync('git', ['remote', 'set-url', 'origin', path.join(tmp, 'gone')], { cwd: repo });
    const result = createTaskWorktrees({ repos: [repo], root: tmp, taskId: 'task-6', branch: 'off', existing: [] });
    expect(result.worktrees).toHaveLength(1);
    expect(result.warnings.join(' ')).toMatch(/fetch/i);
  });

  // Spec failure table: an unregistered directory in the way must not be written into
  it('refuses when the worktree path exists but is not a registered worktree', () => {
    const repo = makeRepo('occupied');
    fs.mkdirSync(path.join(tmp, 'task-7-occ', 'occupied'), { recursive: true });
    expect(() => createTaskWorktrees({ repos: [repo], root: tmp, taskId: 'task-7', branch: 'occ', existing: [] }))
      .toThrow(WorktreeError);
  });

  // Review Focus #2
  it('removes what it made and throws when one repo fails', () => {
    const good = makeRepo('g');
    const bad = path.join(tmp, 'not-a-repo');
    fs.mkdirSync(bad, { recursive: true });
    expect(() => createTaskWorktrees({ repos: [good, bad], root: tmp, taskId: 'task-2', branch: 'b', existing: [] }))
      .toThrow(WorktreeError);
    expect(fs.existsSync(path.join(tmp, 'task-2-b', 'g'))).toBe(false);
  });

  it('rolls back worktrees made in this attempt when a later repo fails mid-way', () => {
    const good = makeRepo('first');
    const bad = makeRepo('second');
    execFileSync('git', ['branch', 'clash'], { cwd: bad });
    const err = (() => {
      try {
        createTaskWorktrees({ repos: [good, bad], root: tmp, taskId: 'task-9', branch: 'clash', existing: [] });
      } catch (e) { return e as WorktreeError; }
    })();
    expect(err).toBeInstanceOf(WorktreeError);
    expect(err!.message).toMatch(/second/);
    expect(fs.existsSync(path.join(tmp, 'task-9-clash', 'first'))).toBe(false);
    expect(execFileSync('git', ['worktree', 'list'], { cwd: good, encoding: 'utf8' })).not.toContain('task-9');
  });

  it('does not remove worktrees from a previous attempt on rollback', () => {
    const kept = makeRepo('kept');
    const bad = makeRepo('bad');
    const first = createTaskWorktrees({ repos: [kept], root: tmp, taskId: 'task-10', branch: 'keep', existing: [] }).worktrees;
    execFileSync('git', ['branch', 'keep'], { cwd: bad });
    expect(() => createTaskWorktrees({ repos: [kept, bad], root: tmp, taskId: 'task-10', branch: 'keep', existing: first }))
      .toThrow(WorktreeError);
    expect(fs.existsSync(first[0].path)).toBe(true);
  });

  it('rejects a subdirectory of a repository', () => {
    const repo = makeRepo('proj');
    const sub = path.join(repo, 'pkg', 'sub');
    fs.mkdirSync(sub, { recursive: true });
    expect(() => createTaskWorktrees({ repos: [sub], root: tmp, taskId: 'task-11', branch: 's', existing: [] }))
      .toThrow(/top level|top-level/);
    expect(fs.existsSync(path.join(tmp, 'task-11-s'))).toBe(false);
  });

  it('prefixes the parent directory name when two repos share a basename', () => {
    const a = makeRepo('dup');
    const b = path.join(tmp, 'elsewhere', 'dup');
    fs.mkdirSync(path.dirname(b));
    execFileSync('git', ['clone', a, b], { stdio: 'pipe' });
    const plain = makeRepo('solo');
    const { worktrees } = createTaskWorktrees({ repos: [a, b, plain], root: tmp, taskId: 'task-12', branch: 'd', existing: [] });
    const dir = path.join(tmp, 'task-12-d');
    expect(worktrees.map(w => w.path)).toEqual([
      path.join(dir, `${path.basename(tmp)}-dup`),
      path.join(dir, 'elsewhere-dup'),
      path.join(dir, 'solo'),
    ]);
    expect(worktrees.every(w => fs.existsSync(w.path))).toBe(true);
  });

  it('keeps disambiguating until distinct repos get distinct directories', () => {
    const a = makeRepo('src-a');
    const mk = (parent: string) => {
      const p = path.join(tmp, parent, 'bitpanda', 'api');
      fs.mkdirSync(path.dirname(p), { recursive: true });
      execFileSync('git', ['clone', a, p], { stdio: 'pipe' });
      return p;
    };
    const r1 = mk('dev');
    const r2 = mk('src');
    const { worktrees } = createTaskWorktrees({ repos: [r1, r2], root: tmp, taskId: 'task-19', branch: 'n', existing: [] });
    expect(worktrees[0].path).not.toBe(worktrees[1].path);
    expect(worktrees.every(w => fs.existsSync(w.path))).toBe(true);
  });

  it('does not mistake a prefixed name for a plain repo as a duplicate', () => {
    const base = makeRepo('src-b');
    const clone = (p: string) => { fs.mkdirSync(path.dirname(p), { recursive: true }); execFileSync('git', ['clone', base, p], { stdio: 'pipe' }); return p; };
    const repos = [clone(path.join(tmp, 'x', 'blockchain', 'api')), clone(path.join(tmp, 'y', 'other', 'api')), clone(path.join(tmp, 'z', 'blockchain-api'))];
    const { worktrees } = createTaskWorktrees({ repos, root: tmp, taskId: 'task-20', branch: 'p', existing: [] });
    expect(new Set(worktrees.map(w => w.path)).size).toBe(3);
  });

  it('rejects the same repo listed twice, including through a symlink', () => {
    const a = makeRepo('twice');
    const link = path.join(tmp, 'link-to-twice');
    fs.symlinkSync(a, link);
    for (const repos of [[a, a], [a, link]]) {
      expect(() => createTaskWorktrees({ repos, root: tmp, taskId: 'task-14', branch: 't', existing: [] }))
        .toThrow(/listed more than once/);
    }
    expect(fs.existsSync(path.join(tmp, 'task-14-t'))).toBe(false);
  });

  it('names a worktree it could not clean up on rollback, keeping the original error first', () => {
    const good = makeRepo('lg');
    const bad = makeRepo('lb');
    execFileSync('git', ['branch', 'leftover'], { cwd: bad });
    const hook = path.join(good, '.git', 'hooks', 'post-checkout');
    fs.writeFileSync(hook, '#!/bin/sh\necho x > build-output.txt\n');
    fs.chmodSync(hook, 0o755);
    let message = '';
    try {
      createTaskWorktrees({ repos: [good, bad], root: tmp, taskId: 'task-21', branch: 'leftover', existing: [] });
    } catch (e) { message = (e as Error).message; }
    const leftoverPath = path.join(tmp, 'task-21-leftover', 'lg');
    expect(fs.existsSync(leftoverPath)).toBe(true);
    expect(message.startsWith(`${bad}: branch "leftover" already exists`)).toBe(true);
    expect(message).toContain(`could not clean up: ${leftoverPath}`);
  });

  it('removes the task directory once empty, but not while a worktree survives', () => {
    const r1 = makeRepo('pa');
    const r2 = makeRepo('pb');
    const clean = createTaskWorktrees({ repos: [r1], root: tmp, taskId: 'task-22', branch: 'c', existing: [] }).worktrees;
    expect(removeTaskWorktrees(clean)).toHaveLength(0);
    expect(fs.existsSync(path.join(tmp, 'task-22-c'))).toBe(false);

    const both = createTaskWorktrees({ repos: [r1, r2], root: tmp, taskId: 'task-23', branch: 'd', existing: [] }).worktrees;
    fs.writeFileSync(path.join(both[1].path, 'dirty.txt'), 'x');
    expect(removeTaskWorktrees(both)).toHaveLength(1);
    expect(fs.existsSync(path.join(tmp, 'task-23-d'))).toBe(true);
    expect(fs.existsSync(both[1].path)).toBe(true);
  });


  it('deletes the branches it created on rollback, so a retry succeeds', () => {
    const good = makeRepo('rg');
    const bad = makeRepo('rb');
    execFileSync('git', ['branch', 'retry'], { cwd: bad });
    expect(() => createTaskWorktrees({ repos: [good, bad], root: tmp, taskId: 'task-15', branch: 'retry', existing: [] }))
      .toThrow(WorktreeError);
    expect(branchExists(good, 'retry')).toBe(false);
    expect(branchExists(bad, 'retry')).toBe(true); // not ours: untouched
    execFileSync('git', ['branch', '-D', 'retry'], { cwd: bad }); // the user fixes the failing repo
    const { worktrees } = createTaskWorktrees({ repos: [good, bad], root: tmp, taskId: 'task-15', branch: 'retry', existing: [] });
    expect(worktrees).toHaveLength(2);
  });

  it('deletes the created branch on rollback even when the clone is on a feature branch', () => {
    const good = makeRepo('fg');
    const bad = makeRepo('fb');
    git(good, 'checkout', '-b', 'BLOC-9999-wip'); // HEAD is a feature branch, as in many real clones
    git(path.join(tmp, 'fg-origin'), 'commit', '--allow-empty', '-m', 'upstream'); // origin moved on; the fetch brings it in
    execFileSync('git', ['branch', 'feat'], { cwd: bad });
    expect(() => createTaskWorktrees({ repos: [good, bad], root: tmp, taskId: 'task-17', branch: 'feat', existing: [] }))
      .toThrow(WorktreeError);
    expect(branchExists(good, 'feat')).toBe(false);
    execFileSync('git', ['branch', '-D', 'feat'], { cwd: bad });
    expect(createTaskWorktrees({ repos: [good, bad], root: tmp, taskId: 'task-17', branch: 'feat', existing: [] }).worktrees)
      .toHaveLength(2);
  });

  it('keeps a created branch that has gained a commit before rollback', () => {
    const good = makeRepo('cg');
    const bad = makeRepo('cb');
    execFileSync('git', ['branch', 'work'], { cwd: bad });
    // A post-checkout hook commits inside the new worktree, standing in for work done mid-attempt.
    const hook = path.join(good, '.git', 'hooks', 'post-checkout');
    fs.writeFileSync(hook, '#!/bin/sh\ngit -c user.email=t@e.com -c user.name=T -c commit.gpgsign=false commit --allow-empty -q -m work\n');
    fs.chmodSync(hook, 0o755);
    expect(() => createTaskWorktrees({ repos: [good, bad], root: tmp, taskId: 'task-18', branch: 'work', existing: [] }))
      .toThrow(WorktreeError);
    expect(branchExists(good, 'work')).toBe(true);
  });

  it('normal removal never deletes the branch', () => {
    const good = makeRepo('kg');
    const { worktrees } = createTaskWorktrees({ repos: [good], root: tmp, taskId: 'task-16', branch: 'unsafe', existing: [] });
    removeTaskWorktrees(worktrees);
    expect(branchExists(good, 'unsafe')).toBe(true);
  });

  it('reuses a branch recorded in this task and does not re-create it', () => {
    const repo = makeRepo('r');
    const first = createTaskWorktrees({ repos: [repo], root: tmp, taskId: 'task-3', branch: 'reuse-me', existing: [] }).worktrees;
    removeTaskWorktrees(first);
    const again = createTaskWorktrees({ repos: [repo], root: tmp, taskId: 'task-3', branch: 'reuse-me', existing: first }).worktrees;
    expect(again[0].path).toBe(first[0].path);
  });

  it('reuses an existing worktree directory that is registered to this task', () => {
    const repo = makeRepo('restart');
    const first = createTaskWorktrees({ repos: [repo], root: tmp, taskId: 'task-8', branch: 'again', existing: [] }).worktrees;
    // The directory is still there — a restart, not an error.
    const second = createTaskWorktrees({ repos: [repo], root: tmp, taskId: 'task-8', branch: 'again', existing: first }).worktrees;
    expect(second[0].path).toBe(first[0].path);
    expect(fs.existsSync(second[0].path)).toBe(true);
  });

  // Review Focus #1
  it('refuses a branch that exists but is not this task\'s', () => {
    const repo = makeRepo('h');
    execFileSync('git', ['branch', 'taken'], { cwd: repo });
    expect(() => createTaskWorktrees({ repos: [repo], root: tmp, taskId: 'task-4', branch: 'taken', existing: [] }))
      .toThrow(/ticketKey/);
  });

  it('reports a dirty worktree instead of throwing on removal', () => {
    const repo = makeRepo('i');
    const { worktrees } = createTaskWorktrees({ repos: [repo], root: tmp, taskId: 'task-5', branch: 'd', existing: [] });
    fs.writeFileSync(path.join(worktrees[0].path, 'dirty.txt'), 'x');
    const failed = removeTaskWorktrees(worktrees);
    expect(failed).toHaveLength(1);
    expect(fs.existsSync(worktrees[0].path)).toBe(true);
  });

  it('reports an empty record and still removes the others', () => {
    const repo = makeRepo('k');
    const { worktrees } = createTaskWorktrees({ repos: [repo], root: tmp, taskId: 'task-13', branch: 'e', existing: [] });
    const bogus = { repo: '', path: '', branch: '' };
    const failed = removeTaskWorktrees([bogus, ...worktrees]);
    expect(failed).toHaveLength(1);
    expect(failed[0].worktree).toBe(bogus);
    expect(failed[0].reason).toMatch(/invalid/i);
    expect(fs.existsSync(worktrees[0].path)).toBe(false);
  });
});
