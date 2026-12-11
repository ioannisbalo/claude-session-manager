import fs from 'fs';

/**
 * Write a file so that a reader — or the app after a crash — sees either the old contents or the
 * new, never a truncated mix: write beside it, then rename over it, which is atomic on one volume.
 */
export function writeFileAtomic(file: string, content: string): void {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, content, 'utf-8');
  fs.renameSync(tmp, file);
}
