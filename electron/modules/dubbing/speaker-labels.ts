import { isNonDialogueMetaLine } from './non-dialogue-meta';

export const UNKNOWN_SPEAKER = /^(?:(?:unknown|unidentified|uncertain|bilinmeyen|bilinmiyor|belirsiz)(?:$|[\s_-]|\d)|(?:macerac[ıi]|adventurer)[\s_-]*\d+$|\?$)/i;

const genericSpeakerRoles = new Set([
  'adventurer', 'adventurers', 'maceraci', 'maceracilar', 'kidnapper', 'kidnappers', 'official',
  'speaker', 'spk', 'konusmaci', 'male', 'female', 'man', 'woman', 'boy', 'girl', 'child', 'adult',
  'erkek', 'kadin', 'adam', 'cocuk', 'kiz', 'oglan', 'guard', 'soldier', 'villager', 'doctor',
  'doktor', 'gorevli', 'gorevlisi', 'attendant', 'nurse', 'hemsire', 'muhafiz', 'asker', 'koylu', 'student',
  'ogrenci', 'extra', 'figuran', 'servant', 'hizmetci', 'maid', 'noble', 'soylu', 'anlatici',
  'narrator', 'crowd', 'kalabalik', 'karakter', 'character', 'op', 'ed', 'chorus', 'koro', 'background',
  'spiker', 'spikeri', 'memur', 'memuru', 'polis', 'muhabir', 'sunucu', 'paramedik', 'paramedic',
  'announcer', 'anchor', 'reporter', 'officer', 'worker', 'operator', 'operatoru'
]);

const genericRoleSuffixPattern = /(?:^|[\s_-])(gorevli(?:si)?|spiker(?:i)?|memur(?:u)?|polis|muhabir(?:i)?|sunucu(?:su)?|doktor(?:u)?|hemsire(?:si)?|asker(?:i)?|muhafiz(?:i)?|koylu(?:su)?|ogrenci(?:si)?|hizmetci(?:si)?|figuran|paramedik|paramedic|announcer|anchor|reporter|official|dispatcher|responder|rescuer|officer|worker|operator(?:u)?|guard|soldier|villager|attendant|servant|narrator|anlatici|crowd|kalabalik)(?:[\s_-]*\d+)?$/;

export function isGenericSpeakerLabel(speaker: string): boolean {
  const key = speaker.trim().toLowerCase().normalize('NFD').replace(/\p{M}/gu, '').replace(/ı/g, 'i');
  return !key || UNKNOWN_SPEAKER.test(key) ||
    genericSpeakerRoles.has(key.replace(/[\s_-]*\d+$/, '')) ||
    genericRoleSuffixPattern.test(key);
}

export function isVoiceprintName(name: unknown): name is string {
  if (typeof name !== 'string' || !name.trim() || isNonDialogueMetaLine({ speaker: name })) return false;
  const label = name.trim().replace(/::inner$/i, '');
  return !(
    isGenericSpeakerLabel(label.replace(/^(?:child|adult)\s+/i, '')) ||
    /^spk(?:[_\s-]|$)/i.test(label) ||
    /^(speaker|unknown|bilinmeyen|anlat[ıi]c[ıi]|narrator|crowd|chorus|koro|background)(?:[\s_-]|\d+$|$)/i.test(label) ||
    /^(male|female|man|woman|boy|girl|child)(?:[\s_-]+(?:teenager|teen|adult|elder|old|young|voice|speaker|extra|student|villager|guard|soldier|maid|servant|noble|kid|person|character|1|2|3|4|5|6|7|8|9)|\s*\d*)$/i.test(
      label
    ) ||
    /^(konu[şs]mac[ıi]|erkek|kad[ıi]n|[çc]ocuk(?:\s+erkek|\s+k[ıi]z)?|k[ıi]z(?:\s+[çc]ocuk)?|o[ğg]lan|adam|gen[çc]|k[öo]yl[üu]|muhaf[ıi]z|asker|hizmet[çc]i|[öo][ğg]renci|soylu|fig[üu]ran|guard|soldier|villager|noble|extra)\s*\d*$/i.test(label) ||
    /\s+\d+$/.test(label)
  );
}

