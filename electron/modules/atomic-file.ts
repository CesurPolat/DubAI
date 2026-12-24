import { randomUUID } from 'node:crypto';
import { renameSync, rmSync, writeFileSync } from 'node:fs';

export function writeTextAtomically(filePath: string, text: string): void {
  const temporaryPath = `${filePath}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporaryPath, text, 'utf8');
    renameSync(temporaryPath, filePath);
  } catch (error) {
    try {
      rmSync(temporaryPath, { force: true });
    } catch (cleanupError) {
      console.warn('[Storage] Could not remove temporary file', temporaryPath, cleanupError);
    }
    throw error;
  }
}
