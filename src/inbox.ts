import fs from 'fs';
import os from 'os';
import path from 'path';

/**
 * Where other tools drop tasks for the app to create: one JSON file per task (the shape
 * importInboxTask reads). Beside the app's workspaces and worktrees rather than in Electron's
 * userData, whose folder name differs between `npm start` and a packaged build — a sender needs
 * one fixed path.
 */
export function inboxDir(): string {
  return path.join(os.homedir(), '.claude-session-manager', 'inbox');
}

const REJECTED = 'rejected';

/**
 * A file that does not parse may simply still be being written. Only once it has been left alone
 * this long is it judged broken.
 */
const SETTLE_MS = 5000;

export interface InboxScan {
  /** Parsed messages, by file name, oldest name first so a batch imports in a stable order. */
  ready: Array<{ file: string; raw: unknown }>;
  /** Files that still do not parse after SETTLE_MS: to be moved aside. */
  broken: string[];
  /** Whether a fresh unparsable file was left for a later scan. */
  pending: boolean;
}

function isMessageName(name: string): boolean {
  return name.endsWith('.json') && !name.startsWith('.') && path.basename(name) === name;
}

export function scanInbox(dir: string, now: number): InboxScan {
  const result: InboxScan = { ready: [], broken: [], pending: false };
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return result;
  }

  const names = entries.filter(e => e.isFile() && isMessageName(e.name)).map(e => e.name).sort();
  for (const file of names) {
    const full = path.join(dir, file);
    try {
      result.ready.push({ file, raw: JSON.parse(fs.readFileSync(full, 'utf-8')) });
    } catch {
      let age = Infinity;
      try { age = now - fs.statSync(full).mtimeMs; } catch { continue; /* gone meanwhile */ }
      if (age < SETTLE_MS) result.pending = true;
      else result.broken.push(file);
    }
  }
  return result;
}

/**
 * Retire a message: deleted once handled, moved to `rejected/` when it could not be — kept for the
 * user to read, and out of the way so it is not retried on every scan. The name arrives over IPC,
 * so anything but a plain message name in this directory is ignored.
 */
export function finishInboxFile(dir: string, file: string, outcome: 'done' | 'rejected'): void {
  if (!isMessageName(file)) return;
  const full = path.join(dir, file);
  try {
    if (outcome === 'done') {
      fs.unlinkSync(full);
    } else {
      fs.mkdirSync(path.join(dir, REJECTED), { recursive: true });
      fs.renameSync(full, path.join(dir, REJECTED, file));
    }
  } catch { /* already gone */ }
}
