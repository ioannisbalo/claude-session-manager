// Main-process only: never import this from src/renderer/ or src/app-state-logic.ts.
//
// A task workspace is a directory of symlinks to the repos' real checkouts. It exists for the
// one thing worktrees were genuinely good at — putting every repo a task needs under one root,
// wherever they actually live on disk — without the thing they were bad at, which is making a
// second checkout that has no venv, no .idea and no local config.
//
// The link target IS the configured project, so everything already set up there keeps working,
// and the IDE goes on opening the real path. Branch switching happens in the real checkout
// (see branch.ts); this module never runs git.
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { WorktreeError, validateRepo, repoDirNames } from './worktree';

export function workspaceRoot(): string {
  return path.join(os.homedir(), '.claude-session-manager', 'workspaces');
}

export function taskWorkspacePath(root: string, taskId: string, branch: string): string {
  return path.join(root, `${taskId}-${branch}`);
}

export interface WorkspaceLink {
  /** The real checkout. */
  repo: string;
  /** The symlink inside the workspace that points at it. */
  link: string;
}

/**
 * Assemble the workspace. All-or-nothing: either every repo has a link, or the links this call
 * created are removed and a WorktreeError is thrown.
 *
 * A link that already points at the right repo is kept rather than recreated, so pressing + twice
 * is harmless. Anything else occupying the path — a different link, a real directory — is refused
 * by name instead of being replaced, because this code must never delete something it did not make.
 */
export function createSymlinkWorkspace(opts: {
  repos: string[];
  root: string;
  taskId: string;
  branch: string;
}): { path: string; links: WorkspaceLink[] } {
  const { repos, root, taskId, branch } = opts;

  if (repos.length === 0) {
    throw new WorktreeError('No repositories on this task, so there was nothing to assemble.', '');
  }
  // repoDirNames cannot tell two copies of one path apart, and neither can the user.
  const resolved = repos.map(r => path.resolve(r));
  const duplicate = resolved.find((r, i) => resolved.indexOf(r) !== i);
  if (duplicate !== undefined) {
    throw new WorktreeError(`${duplicate}: listed twice on this task`, duplicate);
  }
  repos.forEach(validateRepo);

  const wsPath = taskWorkspacePath(root, taskId, branch);
  const dirNames = repoDirNames(repos);
  const links: WorkspaceLink[] = [];
  const created: string[] = [];

  try {
    fs.mkdirSync(wsPath, { recursive: true });
    for (const repo of repos) {
      const link = path.join(wsPath, dirNames.get(repo)!);
      const target = fs.realpathSync(repo);
      const existing = lstatOrNull(link);

      if (existing?.isSymbolicLink()) {
        if (fs.realpathSync(link) !== target) {
          throw new WorktreeError(
            `${link} already points somewhere else. Remove it, or rename the task so the ` +
            'workspace directory differs.',
            repo,
          );
        }
      } else if (existing) {
        throw new WorktreeError(`${link} already exists and is not a link to ${target}.`, repo);
      } else {
        fs.symlinkSync(target, link);
        created.push(link);
      }
      links.push({ repo, link });
    }
  } catch (err) {
    for (const link of created) unlinkIfLink(link);
    removeIfEmpty(wsPath);
    throw err instanceof WorktreeError
      ? err
      : new WorktreeError(err instanceof Error ? err.message : String(err), '');
  }

  return { path: wsPath, links };
}

/**
 * Unlink every symlink in the workspace and remove the directory if that empties it.
 *
 * This is the one genuinely dangerous operation in the design: the workspace is full of pointers
 * into the user's real repositories. fs.rm on a symlink unlinks it rather than following it, so
 * the hazard is not recursion itself — it is resolving the path first (fs.realpathSync(p), which
 * deletes the repo) or appending a trailing slash (`p + '/'`, which makes the delete follow the
 * link). Both are tested. Never introduce either.
 *
 * Whatever is not a symlink — a `.claude` directory the user or the CLI put there — is left alone
 * and reported, so the workspace stays visible rather than being silently half-deleted.
 */
export function removeWorkspace(wsPath: string): { removed: string[]; leftovers: string[] } {
  const removed: string[] = [];
  const leftovers: string[] = [];

  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(wsPath, { withFileTypes: true });
  } catch {
    return { removed, leftovers }; // already gone
  }

  for (const entry of entries) {
    const full = path.join(wsPath, entry.name);
    // Dirent.isSymbolicLink reflects lstat, so a link to a directory is not reported as one.
    if (entry.isSymbolicLink()) {
      unlinkIfLink(full);
      removed.push(full);
    } else {
      leftovers.push(full);
    }
  }

  if (leftovers.length === 0) removeIfEmpty(wsPath);
  return { removed, leftovers };
}

function lstatOrNull(p: string): fs.Stats | null {
  try { return fs.lstatSync(p); } catch { return null; }
}

/** Unlinks only when the path is still a symlink, so a real directory is never removed. */
function unlinkIfLink(p: string): void {
  try {
    if (fs.lstatSync(p).isSymbolicLink()) fs.unlinkSync(p);
  } catch { /* already gone */ }
}

function removeIfEmpty(dir: string): void {
  try { fs.rmdirSync(dir); } catch { /* not empty, or already gone */ }
}
