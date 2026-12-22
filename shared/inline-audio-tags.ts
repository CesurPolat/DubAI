export function stripInlineAudioTags(text: string): string {
  return text
    .replace(/\[([^\[\]\r\n]+)\]/g, (tag, label: string) =>
      /^(or[iİı]j[iİı]nal|original)$/i.test(label.trim()) ? tag : ' '
    )
    .replace(/\s+/g, ' ')
    .trim();
}

export function modelSupportsInlineAudioTags(model: string): boolean {
  const id = model.trim().toLowerCase().split(':', 1)[0];
  return id.startsWith('fish-audio/') ||
    id === 'elevenlabs/eleven-v4' ||
    id === 'elevenlabs/eleven-v3';
}
