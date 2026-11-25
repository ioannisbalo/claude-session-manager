import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { transcriptExists } from './claude-transcripts';

describe('transcriptExists', () => {
  const id = '0b6f2c7e-4a1d-4c3b-9e8f-2d5a6b7c8d9e';
  let projectsDir: string;

  beforeEach(() => {
    projectsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'csm-projects-'));
  });

  afterEach(() => {
    fs.rmSync(projectsDir, { recursive: true, force: true });
  });

  it('finds a transcript in any project directory', () => {
    // The directory name is Claude's encoding of the cwd, which this app does not
    // reproduce; the id alone is unique, so every project directory is searched.
    fs.mkdirSync(path.join(projectsDir, '-Users-someone-repo'));
    fs.writeFileSync(path.join(projectsDir, '-Users-someone-repo', `${id}.jsonl`), '{}\n');
    expect(transcriptExists(id, projectsDir)).toBe(true);
  });

  it('is false when no project directory holds the transcript', () => {
    fs.mkdirSync(path.join(projectsDir, '-Users-someone-repo'));
    fs.writeFileSync(path.join(projectsDir, '-Users-someone-repo', 'other.jsonl'), '{}\n');
    expect(transcriptExists(id, projectsDir)).toBe(false);
  });

  it('never looks up something that is not a conversation id', () => {
    // The id arrives over IPC and becomes part of a path, so a traversal must not
    // be able to probe for arbitrary .jsonl files.
    fs.mkdirSync(path.join(projectsDir, 'p'));
    fs.writeFileSync(path.join(projectsDir, 'secret.jsonl'), '{}\n');
    expect(transcriptExists('../secret', projectsDir)).toBe(false);
  });

  it('is false when the projects directory does not exist', () => {
    expect(transcriptExists(id, path.join(projectsDir, 'missing'))).toBe(false);
  });
});
