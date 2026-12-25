interface DeliveryContext {
  speakingStyle?: string;
  speakerReason?: string;
  isInnerMonologue?: boolean;
  prosodyHint?: string;
  audioEmotion?: string;
}

interface SceneSegment extends DeliveryContext {
  id: string;
  start: number;
  end: number;
  speaker?: string;
  text?: string;
  energyHint?: string;
}

interface SceneEmotion {
  effectiveStyle: string;
  sceneMood: string;
  escalated: boolean;
  highEmotion: boolean;
}

const MAX_SCENE_GAP_SEC = 6;
const NEIGHBOR_WINDOW = 2;
const INNER_DELIVERY = /\b(?:inner (?:monologue|thoughts?|voice)|adult inner|ic ses\w*|ic monolog\w*)\b/;
const ADULT_INNER = /\b(?:adult inner|yetiskin ic (?:ses\w*|monolog\w*)|inner (?:monologue|thoughts?|voice)\s*\(adult\))(?=\W|$)/;
const GENERIC_STYLE = /^(?:(?:speak|deliver)\s+)?(?:naturally|natural|normally|normal|neutral|default|dogal konus)?[.!]?$/;

const MOODS = [
  { name: 'panic', cue: 'with restrained urgency', pattern: /\b(?:panic\w*|frantic\w*|panik\w*)\b/, high: true },
  { name: 'anger', cue: 'with restrained tension', pattern: /\b(?:angr\w*|anger\w*|furious\w*|enrag\w*|ofke\w*)\b/, high: true },
  { name: 'fear', cue: 'with quiet tension', pattern: /\b(?:fear\w*|scared|terrif\w*|trembl\w*|korku\w*)\b/, high: true },
  { name: 'distress', cue: 'with subdued distress', pattern: /\b(?:cry|crying|sob|sobbing|agla\w*)\b/, high: true },
  { name: 'agitation', cue: 'with controlled urgency', pattern: /\b(?:shout\w*|scream\w*|yell\w*|bagir\w*|ciglik\w*|vocal burst)\b/, high: true },
  { name: 'sadness', cue: 'with quiet sorrow', pattern: /\b(?:sad\w*|sorrow\w*|grief|uzgun\w*)\b/, high: false },
  { name: 'surprise', cue: 'with sudden surprise', pattern: /\b(?:surpris\w*|shock\w*|astonish\w*|saskin\w*)\b/, high: false },
  { name: 'urgency', cue: 'with quiet urgency', pattern: /\b(?:urgen\w*|alarm\w*|acele\w*)\b/, high: false },
  { name: 'relief', cue: 'with a hint of relief', pattern: /\b(?:relie[fv]\w*|rahatla\w*)\b/, high: false },
  { name: 'solemnity', cue: 'with a quiet, solemn tone', pattern: /\b(?:solemn\w*|prayer\w*|dua)\b/, high: false },
  { name: 'whisper', cue: 'in a quiet, low voice', pattern: /\b(?:whisper\w*|fisil\w*)\b/, high: false }
];

function normalizeCue(text = ''): string {
  return text.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '').replace(/ı/g, 'i')
    .trim().replace(/\s+/g, ' ');
}

function deliveryCues({ speakingStyle, speakerReason }: DeliveryContext): string {
  return `${normalizeCue(speakingStyle)} ${normalizeCue(speakerReason)}`;
}

function isInnerDelivery(context: DeliveryContext): boolean {
  return Boolean(context.isInnerMonologue) || INNER_DELIVERY.test(deliveryCues(context));
}

export function resolveVoiceIdentityKey(speaker: string, opts: DeliveryContext = {}): string {
  const key = speaker.trim().toLowerCase().replace(/\s+/g, ' ');
  const explicitlyAdult = ADULT_INNER.test(deliveryCues(opts));
  if (!opts.isInnerMonologue && !explicitlyAdult) return key;
  if (/^adult\b/.test(key)) return key;
  const child = key.match(/^child (.+)$/);
  if (child) return `adult ${child[1]}`;
  return explicitlyAdult && key ? `adult ${key}` : `${key}::inner`;
}

function emotionCues(speakingStyle?: string, text?: string, audioEmotion?: string, prosodyHint?: string): string {
  const tags = text?.match(/\[[^\[\]\r\n]+\]/g) ?? [];
  return normalizeCue([speakingStyle, ...tags, audioEmotion, prosodyHint].join(' '));
}

function parseAudioEmotionIntensity(audioEmotion?: string): { label: string; intensity?: string; hint?: string } | null {
  const raw = audioEmotion?.trim();
  if (!raw) return null;
  const match = raw.match(/^([a-z-]+)\s*(?:\((low|medium|high)\))?\s*(?::\s*(.+))?$/i);
  if (!match) return { label: raw.toLowerCase(), hint: raw };
  return {
    label: match[1].toLowerCase(),
    intensity: match[2]?.toLowerCase(),
    hint: match[3]?.trim()
  };
}

function buildAcousticDeliveryCue(baseStyle: string, audioEmotion?: string, prosodyHint?: string): string {
  const existing = normalizeCue(baseStyle);
  const parts: string[] = [];
  const parsedEmotion = parseAudioEmotionIntensity(audioEmotion);

  if (parsedEmotion && parsedEmotion.label !== 'neutral') {
    const labelNorm = normalizeCue(parsedEmotion.label);
    const hintText = parsedEmotion.hint?.trim() || '';
    const hintNorm = normalizeCue(hintText);
    const labelAlreadyCovered =
      existing.includes(labelNorm.slice(0, Math.min(4, labelNorm.length))) ||
      hintNorm.includes(labelNorm.slice(0, Math.min(4, labelNorm.length)));

    if (hintText && !existing.includes(hintNorm)) {
      parts.push(labelAlreadyCovered ? hintText : `${parsedEmotion.label}, ${hintText}`);
    } else if (!labelAlreadyCovered) {
      parts.push(parsedEmotion.intensity === 'high' ? `${parsedEmotion.label} (${parsedEmotion.intensity})` : parsedEmotion.label);
    }
  }

  if (prosodyHint?.trim()) {
    const combinedNorm = normalizeCue(`${baseStyle} ${parts.join(' ')}`);
    for (const clause of prosodyHint.split(',').map((c) => c.trim()).filter(Boolean)) {
      const clauseNorm = normalizeCue(clause);
      const tokens = clauseNorm.split(' ').filter((t) => t.length >= 4);
      const alreadyMentioned = tokens.length > 0 && tokens.every((t) => combinedNorm.includes(t));
      if (!alreadyMentioned) {
        parts.push(clause);
      }
    }
  }

  return parts.join(', ');
}

export function isHighIntensityEmotion(
  speakingStyle?: string,
  text?: string,
  audioEmotion?: string,
  prosodyHint?: string
): boolean {
  const cues = emotionCues(speakingStyle, text, audioEmotion, prosodyHint);
  if (MOODS.some((mood) => mood.high && mood.pattern.test(cues))) return true;
  const parsedEmotion = parseAudioEmotionIntensity(audioEmotion);
  return Boolean(parsedEmotion && parsedEmotion.label !== 'neutral' && parsedEmotion.intensity === 'high');
}

export function deriveSceneEmotionFlow(segments: ReadonlyArray<SceneSegment>): Map<string, SceneEmotion> {
  const ordered = [...segments].sort((a, b) => a.start - b.start || a.end - b.end);
  let scene = 0;
  let sceneEnd = -Infinity;
  const lines = ordered.map((segment) => {
    if (segment.start - sceneEnd > MAX_SCENE_GAP_SEC) {
      scene++;
      sceneEnd = segment.end;
    } else {
      sceneEnd = Math.max(sceneEnd, segment.end);
    }
    const style = segment.speakingStyle?.trim() ?? '';
    const normalizedStyle = normalizeCue(style);
    const inner = isInnerDelivery(segment);
    const cues = emotionCues(style, segment.text, segment.audioEmotion, segment.prosodyHint);
    const acousticCue = inner ? '' : buildAcousticDeliveryCue(style, segment.audioEmotion, segment.prosodyHint);
    return {
      segment, scene, style, normalizedStyle, inner, acousticCue,
      generic: GENERIC_STYLE.test(normalizedStyle),
      identity: resolveVoiceIdentityKey(segment.speaker ?? '', segment),
      mood: inner ? undefined : MOODS.find((mood) => mood.pattern.test(cues)),
      highEmotion: !inner && isHighIntensityEmotion(style, segment.text, segment.audioEmotion, segment.prosodyHint),
      repetitions: 1
    };
  });

  const flow = new Map<string, SceneEmotion>();
  for (const [index, line] of lines.entries()) {
    let effectiveStyle = line.style;
    let sceneMood = line.mood?.name ?? 'neutral';
    let escalated = false;
    const isNeighbor = (candidate: typeof line | undefined) => candidate?.scene === line.scene &&
      Math.max(line.segment.start, candidate.segment.start) - Math.min(line.segment.end, candidate.segment.end) <= MAX_SCENE_GAP_SEC;
    if (line.inner) {
      effectiveStyle = line.generic
        ? 'Calm, reflective inner monologue'
        : /\b(?:calm\w*|reflect\w*|sakin\w*)\b/.test(line.normalizedStyle) ? line.style
        : `${line.style}, with a calm, reflective inner voice`;
      sceneMood = 'reflective';
    } else if (line.acousticCue) {
      effectiveStyle = line.generic
        ? line.acousticCue
        : `${line.style.replace(/[.!]$/, '')}, ${line.acousticCue}`;
      if (!line.generic && line.identity) {
        const previous = lines.slice(Math.max(0, index - NEIGHBOR_WINDOW), index).reverse()
          .find((candidate) => isNeighbor(candidate) && candidate.identity === line.identity && !candidate.inner);
        if (previous?.normalizedStyle === line.normalizedStyle) {
          line.repetitions = previous.repetitions + 1;
          effectiveStyle = `${effectiveStyle.replace(/[.!]$/, '')}, ${line.repetitions === 2 ? 'growing more urgent' : 'urgent and tense'}`;
          escalated = true;
        }
      }
    } else if (line.generic && !line.mood) {
      for (let distance = 1; distance <= NEIGHBOR_WINDOW; distance++) {
        const neighbor = [lines[index - distance], lines[index + distance]]
          .find((candidate) => isNeighbor(candidate) && candidate.mood);
        if (!neighbor?.mood) continue;
        effectiveStyle = `${line.style.replace(/[.!]$/, '') || 'Speak naturally'}, ${neighbor.mood.cue}`;
        sceneMood = neighbor.mood.name;
        break;
      }
    } else if (!line.generic && line.identity) {
      const previous = lines.slice(Math.max(0, index - NEIGHBOR_WINDOW), index).reverse()
        .find((candidate) => isNeighbor(candidate) && candidate.identity === line.identity && !candidate.inner);
      if (previous?.normalizedStyle === line.normalizedStyle) {
        line.repetitions = previous.repetitions + 1;
        effectiveStyle = `${line.style.replace(/[.!]$/, '')}, ${line.repetitions === 2 ? 'growing more urgent' : 'urgent and tense'}`;
        escalated = true;
      }
    }
    flow.set(line.segment.id, { effectiveStyle, sceneMood, escalated, highEmotion: line.highEmotion });
  }
  return flow;
}
