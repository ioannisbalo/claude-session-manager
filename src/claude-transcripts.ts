import fs from 'fs';
import os from 'os';
import path from 'path';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Whether a value has the shape of a Claude conversation id. Ids reach the app from a state file
 * that may be hand-edited and over IPC, and end up in a CLI argv and in a file path, so nothing
 * else is ever passed on.
 */
export function isConversationId(value: unknown): value is string {
  return typeof value === 'string' && UUID.test(value);
}

/** Where Claude Code keeps one directory of transcripts per working directory. */
export function claudeProjectsDir(): string {
  const configDir = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
  return path.join(configDir, 'projects');
}

/**
 * Whether Claude Code has a transcript for this conversation id, i.e. whether `--resume <id>` can
 * succeed. Claude writes nothing until the first message, so a session opened and never used has
 * no transcript, and Claude deletes old transcripts on its own schedule (`cleanupPeriodDays`).
 *
 * Every project directory is searched rather than the one for a given cwd: the directory name is
 * Claude's private encoding of the path, and a conversation id is unique on its own.
 */
export function transcriptExists(uuid: string, projectsDir: string = claudeProjectsDir()): boolean {
  if (!isConversationId(uuid)) return false;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(projectsDir, { withFileTypes: true });
  } catch {
    return false;
  }
  return entries.some(entry =>
    entry.isDirectory() && fs.existsSync(path.join(projectsDir, entry.name, `${uuid}.jsonl`)));
}
