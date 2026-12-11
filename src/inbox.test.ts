import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { scanInbox, finishInboxFile } from './inbox';

describe('inbox', () => {
  let dir: string;
  const write = (name: string, content: string, ageMs = 0) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, content);
    const t = (Date.now() - ageMs) / 1000;
    fs.utimesSync(file, t, t);
  };

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'csm-inbox-'));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  describe('scanInbox', () => {
    it('returns each JSON message, oldest file name first', () => {
      write('b.json', '{"title":"B"}');
      write('a.json', '{"title":"A"}');

      const result = scanInbox(dir, Date.now());

      expect(result.ready).toEqual([
        { file: 'a.json', raw: { title: 'A' } },
        { file: 'b.json', raw: { title: 'B' } },
      ]);
      expect(result.broken).toEqual([]);
      expect(result.pending).toBe(false);
    });

    it('ignores files that are not JSON, and the rejected folder', () => {
      write('notes.txt', 'hello');
      write('.a.json.tmp', '{');
      fs.mkdirSync(path.join(dir, 'rejected'));

      expect(scanInbox(dir, Date.now()).ready).toEqual([]);
    });

    it('waits for a fresh file that does not parse yet: it may still be being written', () => {
      write('half.json', '{"title":', 100);

      const result = scanInbox(dir, Date.now());

      expect(result.ready).toEqual([]);
      expect(result.broken).toEqual([]);
      expect(result.pending).toBe(true);
    });

    it('gives up on a file that still does not parse once it is a few seconds old', () => {
      write('bad.json', 'not json', 10_000);

      const result = scanInbox(dir, Date.now());

      expect(result.broken).toEqual(['bad.json']);
      expect(result.pending).toBe(false);
    });

    it('is empty when the inbox does not exist', () => {
      expect(scanInbox(path.join(dir, 'missing'), Date.now())).toEqual({ ready: [], broken: [], pending: false });
    });
  });

  describe('finishInboxFile', () => {
    it('deletes a handled message', () => {
      write('a.json', '{}');

      finishInboxFile(dir, 'a.json', 'done');

      expect(fs.existsSync(path.join(dir, 'a.json'))).toBe(false);
    });

    it('moves a rejected message aside, so it is neither lost nor retried', () => {
      write('a.json', '{}');

      finishInboxFile(dir, 'a.json', 'rejected');

      expect(fs.existsSync(path.join(dir, 'a.json'))).toBe(false);
      expect(fs.readFileSync(path.join(dir, 'rejected', 'a.json'), 'utf-8')).toBe('{}');
    });

    it('touches nothing outside the inbox', () => {
      // The name comes back over IPC; a path must not reach a file elsewhere.
      const outside = path.join(dir, 'outside.json');
      fs.writeFileSync(outside, '{}');
      const inbox = path.join(dir, 'inbox');
      fs.mkdirSync(inbox);

      for (const name of ['../outside.json', '/etc/hosts', 'sub/../../outside.json', 'a.txt']) {
        finishInboxFile(inbox, name, 'done');
      }

      expect(fs.existsSync(outside)).toBe(true);
    });

    it('is a no-op when the file is already gone', () => {
      expect(() => finishInboxFile(dir, 'gone.json', 'done')).not.toThrow();
    });
  });
});
