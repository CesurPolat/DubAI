export interface NonDialogueMetaFields {
  speaker?: string;
  speakerReason?: string;
  text?: string;
  originalText?: string;
  translatedText?: string;
}

function normalizeMetaText(value?: string): string {
  return (value ?? '').trim().toLowerCase().normalize('NFD').replace(/\p{M}/gu, '').replace(/ı/g, 'i').replace(/\s+/g, ' ');
}

export function isNonDialogueMetaLine(line: NonDialogueMetaFields): boolean {
  return /^(op|ed|opening|ending|title(?: card)?|screen(?: text)?|sign|caption|credits|jenerik|baslik|ekran(?: basligi| yazisi)?|sarki|muzik|sfx)$/.test(normalizeMetaText(line.speaker)) ||
    /\b(?:ekran (?:baslig|yazis)|title card|on[- ]screen text|episode title|bolum baslig|jenerik|acilis sarki|kapanis sarki)/.test(normalizeMetaText(line.speakerReason)) ||
    [line.text, line.originalText, line.translatedText].some((text) => /^\[(orijinal|original)\]$/.test(normalizeMetaText(text)));
}
