import fs from 'fs';
import os from 'os';
import path from 'path';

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
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(projectsDir, { withFileTypes: true });
  } catch {
    return false;
  }
  return entries.some(entry =>
    entry.isDirectory() && fs.existsSync(path.join(projectsDir, entry.name, `${uuid}.jsonl`)));
}
