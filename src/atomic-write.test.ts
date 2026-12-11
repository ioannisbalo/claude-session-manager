import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { writeFileAtomic } from './atomic-write';

describe('writeFileAtomic', () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'csm-atomic-'));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('replaces the file, leaving no temporary file behind', () => {
    const file = path.join(dir, 'state.json');
    fs.writeFileSync(file, 'old');

    writeFileAtomic(file, 'new');

    expect(fs.readFileSync(file, 'utf-8')).toBe('new');
    expect(fs.readdirSync(dir)).toEqual(['state.json']);
  });

  it('leaves the old file whole when the write fails', () => {
    // A crash mid-write used to leave a truncated state file; now the old one survives.
    const file = path.join(dir, 'state.json');
    fs.writeFileSync(file, 'old');
    fs.mkdirSync(`${file}.tmp`); // the temporary path is taken, so the write cannot happen

    expect(() => writeFileAtomic(file, 'new')).toThrow();
    expect(fs.readFileSync(file, 'utf-8')).toBe('old');
  });
});
