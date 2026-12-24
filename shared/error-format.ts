interface ErrorDetails {
  name?: string;
  message?: string;
  code?: string | number;
  status?: string | number;
  cause?: unknown;
}

function details(err: unknown): ErrorDetails {
  return err && typeof err === 'object' ? err as ErrorDetails : {};
}

export function stripElectronIpcPrefix(raw: string): string {
  return raw.trim().replace(/^(?:(?:Error:\s*)?Error invoking remote method ['"][^'"\r\n]+['"]:\s*(?:Error:\s*)?)+/i, '').trim();
}

export function isAbortLikeError(err: unknown): boolean {
  const { name, message, code } = details(err);
  const raw = typeof err === 'string' ? err : message;
  return [name, code, raw].some((value) => typeof value === 'string' &&
    /(?:^|[^a-z0-9])(?:AbortError|ABORT_ERR|ERR_CANCEL(?:ED|LED)|aborted|cancelled|canceled)(?=$|[^a-z0-9])|iptal edildi/i.test(value));
}

export function formatUserFacingError(
  err: unknown,
  fallback = 'İşlem tamamlanamadı. Lütfen tekrar deneyin.'
): { message: string; isAbort: boolean; code?: string } {
  const { name, message: detail, code, status, cause } = details(err);
  const message = stripElectronIpcPrefix(typeof err === 'string' ? err : typeof detail === 'string' ? detail : '');
  const inner = details(cause);
  const raw = [name, code, message, inner.code, inner.message].filter(Boolean).join(' ');
  const httpStatus = [status, code].map(String).find((value) => /^(401|402|403|429|500|502|503|504)$/.test(value)) ??
    message.match(/(?:^(?:(?:[A-Za-z]*Error):\s*)?|(?:\b|_)(?:HTTP|status(?:\s+code)?)[\s:=_]+|\bfailed with\s+|\(|["'](?:code|status)["']\s*:\s*["']?)(401|402|403|429|500|502|503|504)\b/i)?.[1];
  const systemCode = raw.match(/\b(?:ENOENT|EACCES|EPERM|ENOSPC|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|ECONNRESET)\b/i)?.[0].toUpperCase();
  const mapped = (text: string, mappedCode?: string) => ({
    message: text, isAbort: false, ...(mappedCode ? { code: mappedCode } : {})
  });

  if (httpStatus === '401' || httpStatus === '403' || /\binvalid_api_key\b/i.test(raw)) {
    return mapped('API anahtarı geçersiz veya bu işlem için yetkisiz. Ayarlar’dan sağlayıcı anahtarınızı ve erişim izinlerinizi kontrol edin.', httpStatus ?? 'invalid_api_key');
  }
  if (httpStatus === '402' || /\b(?:insufficient(?:_(?:quota|credits|funds|balance))?|in_flight_budget_exhausted|credits)\b/i.test(raw)) {
    return mapped('Sağlayıcı bakiyesi veya API kredisi yetersiz. Bakiyenizi ve harcama limitinizi kontrol edip tekrar deneyin.', httpStatus ?? '402');
  }
  if (httpStatus === '429' || /\brate[ _-]limit/i.test(raw)) {
    return mapped('Sağlayıcının istek hız sınırına ulaşıldı. Biraz bekleyip tekrar deneyin.', '429');
  }
  if (httpStatus || /\boverloaded\b/i.test(raw)) {
    return mapped('Sağlayıcı geçici olarak yanıt veremiyor. Birkaç dakika sonra tekrar deneyin.', httpStatus ?? '503');
  }
  if (/\bff(?:mpeg|probe)\b/i.test(raw) && /\bENOENT\b|\bspawn(?:ing)?\b/i.test(raw)) {
    return mapped('FFmpeg veya FFprobe çalıştırılamadı. Ayarlar > Sistem ve Kurulum (Settings > System & Setup) bölümünden FFmpeg’i kurun veya yolunu kontrol edin.', systemCode);
  }
  switch (systemCode) {
    case 'ENOENT': return mapped('Dosya bulunamadı. Taşınmış veya silinmiş olabilir. Dosyayı yeniden seçip tekrar deneyin.', systemCode);
    case 'EACCES':
    case 'EPERM': return mapped('Dosyaya erişim izni yok. Dosya veya klasör izinlerini kontrol edin ve dosyayı kullanan uygulamaları kapatın.', systemCode);
    case 'ENOSPC': return mapped('Diskte yeterli boş alan yok. Yer açın veya başka bir hedef klasör seçin.', systemCode);
  }
  if (systemCode || /fetch failed|failed to fetch|\bTimeoutError\b|\btimed out\b|\bSTT_WORKER_TIMEOUT\b/i.test(raw)) {
    return mapped('Bağlantı kurulamadı veya istek zaman aşımına uğradı. İnternet bağlantınızı ya da yerel sunucuyu kontrol edip tekrar deneyin.', systemCode);
  }
  if (isAbortLikeError(err)) {
    return { message: 'İşlem iptal edildi.', isAbort: true, ...(code ? { code: String(code) } : {}) };
  }
  if (/\bSyntaxError\b|\bJSON\b.*(?:pars|unexpected|invalid)|(?:pars|unexpected|invalid).*\bJSON\b/i.test(raw)) {
    return mapped('Veri okunamadı. Dosya bozuk olabilir veya model geçersiz bir yanıt döndürmüş olabilir. Dosyayı ya da modeli kontrol edip tekrar deneyin.');
  }
  return mapped(message || fallback, code === undefined ? undefined : String(code));
}
