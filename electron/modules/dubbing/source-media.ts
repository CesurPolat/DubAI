import * as fs from 'node:fs';

export function requireSourceMedia(filePath: string | undefined): asserts filePath is string {
  if (filePath?.trim() && fs.statSync(filePath, { throwIfNoEntry: false })?.isFile()) {
    fs.accessSync(filePath, fs.constants.R_OK);
    return;
  }
  throw new Error('Kaynak medya dosyası bulunamadı. Video veya ses dosyasını projeye yeniden ekleyin.');
}
