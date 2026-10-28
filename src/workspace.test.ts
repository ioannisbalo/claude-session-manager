import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { WorktreeError } from './worktree';
import {
  workspaceRoot,
  taskWorkspacePath,
  createSymlinkWorkspace,
  removeWorkspace,
} from './workspace';

let tmp: string;

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-test-')));
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

function makeRepo(relative: string): string {
  const repo = path.join(tmp, relative);
  fs.mkdirSync(repo, { recursive: true });
  execFileSync('git', ['init'], { cwd: repo, stdio: 'pipe' });
  fs.writeFileSync(path.join(repo, 'README.md'), 'hello');
  return repo;
}

function ws(repos: string[], taskId = 'task-1', branch = 'BLOC-1-thing') {
  return createSymlinkWorkspace({ repos, root: path.join(tmp, 'workspaces'), taskId, branch });
}

describe('workspaceRoot', () => {
  it('sits beside the worktree root under the home directory', () => {
    expect(workspaceRoot()).toBe(path.join(os.homedir(), '.claude-session-manager', 'workspaces'));
  });
});

describe('taskWorkspacePath', () => {
  it('names the directory for the task and its branch', () => {
    expect(taskWorkspacePath('/root', 'task-7', 'BLOC-1-x')).toBe('/root/task-7-BLOC-1-x');
  });
});

describe('createSymlinkWorkspace', () => {
  it('links every repo into one directory, whatever corner of the disk it lives in', () => {
    const a = makeRepo('Documents/blockchain/bpas');
    const b = makeRepo('Documents/others/renovate');

    const result = ws([a, b]);

    expect(result.path).toBe(path.join(tmp, 'workspaces', 'task-1-BLOC-1-thing'));
    expect(fs.readdirSync(result.path).sort()).toEqual(['bpas', 'renovate']);
    expect(fs.realpathSync(path.join(result.path, 'bpas'))).toBe(a);
    expect(fs.realpathSync(path.join(result.path, 'renovate'))).toBe(b);
  });

  it('creates symlinks, not copies', () => {
    const a = makeRepo('a');
    const link = path.join(ws([a]).path, 'a');

    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
  });

  it('reads the real checkout through the link, so its venv and config are present', () => {
    const a = makeRepo('a');
    fs.mkdirSync(path.join(a, '.venv'));
    fs.writeFileSync(path.join(a, '.venv', 'marker'), 'configured');

    const link = path.join(ws([a]).path, 'a');

    expect(fs.readFileSync(path.join(link, '.venv', 'marker'), 'utf8')).toBe('configured');
  });

  it('disambiguates repos that share a basename', () => {
    const a = makeRepo('blockchain/api');
    const b = makeRepo('payments/api');

    const names = fs.readdirSync(ws([a, b]).path).sort();

    expect(names).toEqual(['blockchain-api', 'payments-api']);
  });

  it('is idempotent: pressing + twice keeps the existing links', () => {
    const a = makeRepo('a');
    const first = ws([a]);
    const inode = fs.lstatSync(path.join(first.path, 'a')).ino;

    const second = ws([a]);

    expect(second.path).toBe(first.path);
    expect(fs.lstatSync(path.join(second.path, 'a')).ino).toBe(inode);
  });

  it('refuses a path already taken by a real directory instead of replacing it', () => {
    const a = makeRepo('a');
    const wsPath = path.join(tmp, 'workspaces', 'task-1-BLOC-1-thing');
    fs.mkdirSync(path.join(wsPath, 'a'), { recursive: true });
    fs.writeFileSync(path.join(wsPath, 'a', 'precious.txt'), 'keep me');

    expect(() => ws([a])).toThrow(WorktreeError);
    expect(fs.readFileSync(path.join(wsPath, 'a', 'precious.txt'), 'utf8')).toBe('keep me');
  });

  it('refuses a link that points at a different repo', () => {
    const a = makeRepo('a');
    const other = makeRepo('other');
    const wsPath = path.join(tmp, 'workspaces', 'task-1-BLOC-1-thing');
    fs.mkdirSync(wsPath, { recursive: true });
    fs.symlinkSync(other, path.join(wsPath, 'a'));

    expect(() => ws([a])).toThrow(/points somewhere else/);
  });

  it('rejects a repo listed twice, which no naming scheme could tell apart', () => {
    const a = makeRepo('a');
    expect(() => ws([a, a])).toThrow(/listed twice/);
  });

  it('rejects a path that is not a git repository', () => {
    const notRepo = path.join(tmp, 'plain');
    fs.mkdirSync(notRepo);
    expect(() => ws([notRepo])).toThrow(WorktreeError);
  });

  it('removes the links it made when a later repo fails, leaving no directory behind', () => {
    const good = makeRepo('good');
    const notRepo = path.join(tmp, 'plain');
    fs.mkdirSync(notRepo);

    expect(() => ws([good, notRepo])).toThrow(WorktreeError);
    expect(fs.existsSync(path.join(tmp, 'workspaces', 'task-1-BLOC-1-thing'))).toBe(false);
  });

  it('leaves a pre-existing link in place when a later repo fails', () => {
    const a = makeRepo('a');
    const notRepo = path.join(tmp, 'plain');
    fs.mkdirSync(notRepo);
    const wsPath = ws([a]).path;

    // Only `created` is rolled back, so the link from the first call survives.
    expect(() => createSymlinkWorkspace({
      repos: [a, notRepo], root: path.join(tmp, 'workspaces'), taskId: 'task-1', branch: 'BLOC-1-thing',
    })).toThrow(WorktreeError);
    expect(fs.lstatSync(path.join(wsPath, 'a')).isSymbolicLink()).toBe(true);
  });
});

describe('removeWorkspace', () => {
  it('unlinks the links and removes the directory', () => {
    const a = makeRepo('a');
    const wsPath = ws([a]).path;

    const result = removeWorkspace(wsPath);

    expect(result.removed).toEqual([path.join(wsPath, 'a')]);
    expect(result.leftovers).toEqual([]);
    expect(fs.existsSync(wsPath)).toBe(false);
  });

  it('NEVER follows a link into the real repository', () => {
    const a = makeRepo('a');
    fs.writeFileSync(path.join(a, 'precious.py'), 'do not delete me');
    fs.mkdirSync(path.join(a, '.venv'));
    const wsPath = ws([a]).path;

    removeWorkspace(wsPath);

    // The whole point of the module: the checkout and everything configured in it survives.
    expect(fs.existsSync(a)).toBe(true);
    expect(fs.readFileSync(path.join(a, 'precious.py'), 'utf8')).toBe('do not delete me');
    expect(fs.existsSync(path.join(a, '.venv'))).toBe(true);
    expect(fs.existsSync(path.join(a, 'README.md'))).toBe(true);
  });

  it('leaves anything that is not a link, and keeps the directory, and says so', () => {
    const a = makeRepo('a');
    const wsPath = ws([a]).path;
    fs.mkdirSync(path.join(wsPath, '.claude'));
    fs.writeFileSync(path.join(wsPath, '.claude', 'settings.json'), '{}');

    const result = removeWorkspace(wsPath);

    expect(result.removed).toEqual([path.join(wsPath, 'a')]);
    expect(result.leftovers).toEqual([path.join(wsPath, '.claude')]);
    expect(fs.existsSync(wsPath)).toBe(true);
    expect(fs.existsSync(path.join(wsPath, '.claude', 'settings.json'))).toBe(true);
  });

  it('is a no-op on a workspace that is already gone', () => {
    expect(() => removeWorkspace(path.join(tmp, 'nothing-here'))).not.toThrow();
    expect(removeWorkspace(path.join(tmp, 'nothing-here'))).toEqual({ removed: [], leftovers: [] });
  });
});
