import { ipcMain, WebContents } from 'electron';
import * as crypto from 'crypto';
import { ConfigService } from './config.service';
import {
  SeriesBrainService,
  SeriesCharacter,
  SeriesCharacterRelation,
  SeriesGlossaryItem,
  SeriesLocation
} from './series-brain.service';

export interface AgentSubtitleSnippet {
  id: string;
  index: number;
  speaker?: string;
  originalText: string;
  translatedText?: string;
}

export interface AgentProposedTranslationEdit {
  segmentId: string;
  index?: number;
  speaker?: string;
  originalText?: string;
  oldText?: string;
  newText: string;
  reason?: string;
}

export interface AgentToolStep {
  id: string;
  toolName: string;
  label: string;
  status: 'running' | 'done' | 'error';
  summary?: string;
}

export interface AgentStreamEvent {
  type: 'step' | 'status';
  step?: AgentToolStep;
  message?: string;
}

export interface AgentRunRequest {
  messages: Array<{ role: 'user' | 'assistant'; content: string }>;
  seriesId?: string | null;
  projectName?: string;
  sourceLang?: string;
  targetLang?: string;
  subtitles?: AgentSubtitleSnippet[];
}

export interface AgentRunResult {
  reply: string;
  steps: AgentToolStep[];
  seriesUpdated: boolean;
  updatedSeriesId?: string;
  proposedEdits: AgentProposedTranslationEdit[];
}

interface LlmToolCall {
  id: string;
  type: 'function';
  function: {
    name: string;
    arguments: string;
  };
}

interface LlmMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_calls?: LlmToolCall[];
  tool_call_id?: string;
  name?: string;
}

interface AgentExecutionContext {
  seriesId: string | null;
  subtitles: AgentSubtitleSnippet[];
  seriesUpdated: boolean;
  proposedEdits: Map<string, AgentProposedTranslationEdit>;
  signal: AbortSignal;
}

const TOOL_LABELS: Record<string, string> = {
  web_search: 'Web araması yapılıyor',
  fetch_webpage: 'Web sayfası okunuyor',
  search_anilist: 'AniList veritabanı sorgulanıyor',
  get_series_bible: 'Seri Hafızası okunuyor',
  search_series_rag: 'Light Novel RAG aranıyor',
  upsert_series_characters: 'Karakterler Seri Hafızasına kaydediliyor',
  add_series_glossary: 'Sözlük terimleri ekleniyor',
  add_series_locations: 'Mekanlar ekleniyor',
  download_character_ref_image: 'Karakter referans görseli indiriliyor',
  read_subtitles: 'Altyazı satırları inceleniyor',
  propose_translation_edits: 'Çeviri revizyon önerileri hazırlanıyor'
};

const AGENT_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'web_search',
      description:
        'Search the public web (DuckDuckGo) for anime/manga/light novel wikis, character appearances, official or Turkish fansub terminology, idioms, and lore.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Search query (English or Turkish)' },
          maxResults: { type: 'number', description: 'Max results to return (1-8, default 5)' }
        },
        required: ['query']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'fetch_webpage',
      description:
        'Fetch and extract clean readable text from a URL (e.g., Fandom Wiki character page, Wikipedia, MyAnimeList, blog/glossary).',
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string', description: 'Full http(s) URL to read' },
          maxChars: { type: 'number', description: 'Max characters to return (default 9000)' }
        },
        required: ['url']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'search_anilist',
      description:
        'Query AniList GraphQL API for an anime or manga series: returns canonical title, synonyms, description, and top characters with names, gender, age, bio, and portrait image URLs.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Anime or manga series title' },
          type: { type: 'string', enum: ['ANIME', 'MANGA'], description: 'Media type (default ANIME)' }
        },
        required: ['query']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'get_series_bible',
      description:
        'Read the currently selected Series Brain (characters, glossary, locations, documents) so you know what already exists before adding or revising.',
      parameters: {
        type: 'object',
        properties: {}
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'search_series_rag',
      description:
        'Search the uploaded Light Novel / lore documents in the active Series Brain via hybrid BM25 + vector RAG.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Search query' },
          topK: { type: 'number', description: 'Number of passages (default 4)' },
          volumeTag: { type: 'string', description: 'Optional volume tag filter' }
        },
        required: ['query']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'upsert_series_characters',
      description:
        'Add new characters or update existing ones in the active Series Brain (non-destructive merge). Use Turkish for personality/speechStyle/notes/colors.',
      parameters: {
        type: 'object',
        properties: {
          characters: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                name: { type: 'string' },
                aliases: { type: 'array', items: { type: 'string' } },
                gender: { type: 'string', enum: ['female', 'male', 'unknown'] },
                ageGroup: { type: 'string', enum: ['child', 'young', 'adult', 'mature'] },
                personality: { type: 'string' },
                speechStyle: { type: 'string' },
                relations: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      targetName: { type: 'string' },
                      formality: { type: 'string', enum: ['sen', 'siz'] },
                      note: { type: 'string' }
                    },
                    required: ['targetName', 'formality']
                  }
                },
                visual: {
                  type: 'object',
                  properties: {
                    hairColor: { type: 'string' },
                    eyeColor: { type: 'string' },
                    outfitColor: { type: 'string' },
                    skinTone: { type: 'string' },
                    auraColor: { type: 'string' },
                    notes: { type: 'string' }
                  }
                }
              },
              required: ['name']
            }
          }
        },
        required: ['characters']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'add_series_glossary',
      description:
        'Add special series terms (skills, places, titles, items) and their Turkish translations to the active Series Brain glossary.',
      parameters: {
        type: 'object',
        properties: {
          items: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                sourceTerm: { type: 'string' },
                targetTerm: { type: 'string' },
                category: { type: 'string', enum: ['skill', 'place', 'title', 'item', 'other'] },
                note: { type: 'string' }
              },
              required: ['sourceTerm', 'targetTerm']
            }
          }
        },
        required: ['items']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'add_series_locations',
      description:
        'Add key locations with visual atmosphere and color palette notes to the active Series Brain.',
      parameters: {
        type: 'object',
        properties: {
          locations: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                name: { type: 'string' },
                visualAtmosphere: { type: 'string' },
                paletteNotes: { type: 'string' }
              },
              required: ['name', 'visualAtmosphere']
            }
          }
        },
        required: ['locations']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'download_character_ref_image',
      description:
        'Download an image URL (e.g., from search_anilist imageUrl) into the active Series Brain refs folder and attach it to a character.',
      parameters: {
        type: 'object',
        properties: {
          characterName: { type: 'string', description: 'Canonical character name in Series Brain' },
          imageUrl: { type: 'string', description: 'Direct http(s) image URL' }
        },
        required: ['characterName', 'imageUrl']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'read_subtitles',
      description:
        'Read subtitle lines from the currently open Dubbing project. Supports pagination (startIndex, count) or keyword search.',
      parameters: {
        type: 'object',
        properties: {
          startIndex: { type: 'number', description: '1-based start line index (default 1)' },
          count: { type: 'number', description: 'Number of lines to return (max 60, default 30)' },
          search: { type: 'string', description: 'Optional case-insensitive filter across original/translated/speaker' }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'propose_translation_edits',
      description:
        'Propose revised translations for specific subtitle segments. The user will review and apply them with one click in the UI.',
      parameters: {
        type: 'object',
        properties: {
          edits: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                segmentId: { type: 'string', description: 'Exact segment id from read_subtitles' },
                newText: { type: 'string', description: 'Improved target-language translation' },
                reason: { type: 'string', description: 'Short Turkish explanation of why this edit improves quality' }
              },
              required: ['segmentId', 'newText']
            }
          }
        },
        required: ['edits']
      }
    }
  }
];

function makeId(prefix: string): string {
  return `${prefix}_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
}

function decodeHtmlEntities(str: string): string {
  return str
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&#(\d+);/g, (_m, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_m, h) => String.fromCharCode(parseInt(h, 16)));
}

function stripHtmlToText(html: string): string {
  const cleaned = html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<svg[\s\S]*?<\/svg>/gi, ' ')
    .replace(/<(?:br|p|div|li|tr|h[1-6]|section|article)[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');
  return decodeHtmlEntities(cleaned)
    .replace(/[ \t]+/g, ' ')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export class AiAgentService {
  private readonly webContents: WebContents;
  private readonly seriesBrainService: SeriesBrainService;
  private activeAbortController: AbortController | null = null;

  constructor(webContents: WebContents, seriesBrainService: SeriesBrainService) {
    this.webContents = webContents;
    this.seriesBrainService = seriesBrainService;
    this.initListeners();
  }

  private initListeners(): void {
    ipcMain.handle('agent:run', (_e, req: AgentRunRequest) => this.runAgent(req));
    ipcMain.handle('agent:cancel', () => {
      this.activeAbortController?.abort();
      this.activeAbortController = null;
      return true;
    });
  }

  private emitEvent(event: AgentStreamEvent): void {
    try {
      this.webContents.send('agent:event', event);
    } catch {
      // ignore
    }
  }

  private getLlmConfig(): {
    provider: 'openai' | 'openrouter';
    endpoint: string;
    apiKey: string;
    model: string;
    extraHeaders: Record<string, string>;
  } {
    const provider = ConfigService.get('aiProvider') || 'openai';
    if (provider === 'openrouter') {
      const apiKey = (ConfigService.get('openRouterToken') || '').trim();
      if (!apiKey) throw new Error('OpenRouter API anahtarı tanımlı değil (Ayarlar sayfasından ekleyin).');
      return {
        provider: 'openrouter',
        endpoint: 'https://openrouter.ai/api/v1/chat/completions',
        apiKey,
        model: (ConfigService.get('openRouterModel') || 'openai/gpt-4o-mini').trim(),
        extraHeaders: {
          'HTTP-Referer': 'https://dubai.local',
          'X-Title': 'DubAI Studio Agent'
        }
      };
    }
    const apiKey = (ConfigService.get('gptToken') || '').trim();
    if (!apiKey) throw new Error('OpenAI API anahtarı tanımlı değil (Ayarlar sayfasından ekleyin).');
    return {
      provider: 'openai',
      endpoint: 'https://api.openai.com/v1/chat/completions',
      apiKey,
      model: 'gpt-4o-mini',
      extraHeaders: {}
    };
  }

  private async fetchWithTimeout(
    url: string,
    init: RequestInit = {},
    timeoutMs = 15000,
    parentSignal?: AbortSignal
  ): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const onParentAbort = () => controller.abort();
    parentSignal?.addEventListener('abort', onParentAbort, { once: true });
    try {
      return await fetch(url, {
        ...init,
        signal: controller.signal
      });
    } finally {
      clearTimeout(timer);
      parentSignal?.removeEventListener('abort', onParentAbort);
    }
  }

  private async toolWebSearch(
    args: { query: string; maxResults?: number },
    signal: AbortSignal
  ): Promise<unknown> {
    const query = (args.query || '').trim();
    if (!query) return { error: 'Boş arama sorgusu.' };
    const maxResults = Math.max(1, Math.min(8, Number(args.maxResults) || 5));

    const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
    const res = await this.fetchWithTimeout(
      url,
      {
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
          'Accept-Language': 'tr-TR,tr;q=0.9,en-US;q=0.8,en;q=0.7'
        }
      },
      15000,
      signal
    );
    if (!res.ok) {
      throw new Error(`Web arama hatası (${res.status})`);
    }
    const html = await res.text();
    const results: Array<{ title: string; url: string; snippet: string }> = [];

    const linkRegex = /<a[^>]*class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
    const snippetRegex = /<a[^>]*class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/a>|<div[^>]*class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/div>/gi;

    const snippets: string[] = [];
    let sm: RegExpExecArray | null;
    while ((sm = snippetRegex.exec(html)) !== null) {
      snippets.push(stripHtmlToText(sm[1] || sm[2] || ''));
    }

    let lm: RegExpExecArray | null;
    let idx = 0;
    while ((lm = linkRegex.exec(html)) !== null && results.length < maxResults) {
      let href = decodeHtmlEntities(lm[1]);
      if (href.includes('uddg=')) {
        try {
          const u = new URL(href.startsWith('//') ? `https:${href}` : href);
          const real = u.searchParams.get('uddg');
          if (real) href = real;
        } catch {
          // keep href
        }
      } else if (href.startsWith('//')) {
        href = `https:${href}`;
      }
      const title = stripHtmlToText(lm[2]);
      const snippet = snippets[idx] || '';
      idx++;
      if (title && href.startsWith('http')) {
        results.push({ title, url: href, snippet });
      }
    }

    if (results.length === 0) {
      return { query, results: [], note: 'Sonuç bulunamadı, farklı anahtar kelimelerle tekrar deneyin.' };
    }
    return { query, results };
  }

  private async toolFetchWebpage(
    args: { url: string; maxChars?: number },
    signal: AbortSignal
  ): Promise<unknown> {
    const rawUrl = (args.url || '').trim();
    if (!/^https?:\/\//i.test(rawUrl)) {
      return { error: 'Geçersiz URL (http:// veya https:// ile başlamalı).' };
    }
    const maxChars = Math.max(1000, Math.min(14000, Number(args.maxChars) || 9000));
    const res = await this.fetchWithTimeout(
      rawUrl,
      {
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
          Accept: 'text/html,application/xhtml+xml,text/plain,application/json;q=0.9,*/*;q=0.8'
        }
      },
      16000,
      signal
    );
    if (!res.ok) {
      return { url: rawUrl, error: `Sayfa açılamadı (HTTP ${res.status})` };
    }
    const contentType = res.headers.get('content-type') || '';
    const body = await res.text();
    const text = contentType.includes('text/html') ? stripHtmlToText(body) : body.trim();
    return {
      url: rawUrl,
      length: text.length,
      excerpt: text.slice(0, maxChars)
    };
  }

  private async toolSearchAniList(
    args: { query: string; type?: 'ANIME' | 'MANGA' },
    signal: AbortSignal
  ): Promise<unknown> {
    const search = (args.query || '').trim();
    if (!search) return { error: 'Boş seri adı.' };
    const mediaType = args.type === 'MANGA' ? 'MANGA' : 'ANIME';

    const gql = `
      query ($search: String, $type: MediaType) {
        Media(search: $search, type: $type) {
          id
          title { romaji english native }
          synonyms
          description(asHtml: false)
          genres
          siteUrl
          characters(sort: [ROLE, RELEVANCE], perPage: 16) {
            edges {
              role
              node {
                name { full native alternative }
                gender
                age
                description(asHtml: false)
                image { large }
              }
            }
          }
        }
      }
    `;

    const res = await this.fetchWithTimeout(
      'https://graphql.anilist.co',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json'
        },
        body: JSON.stringify({ query: gql, variables: { search, type: mediaType } })
      },
      15000,
      signal
    );

    if (!res.ok) {
      return { error: `AniList hatası (HTTP ${res.status})` };
    }
    const json = (await res.json()) as {
      data?: {
        Media?: {
          title?: { romaji?: string; english?: string; native?: string };
          synonyms?: string[];
          description?: string;
          genres?: string[];
          siteUrl?: string;
          characters?: {
            edges?: Array<{
              role?: string;
              node?: {
                name?: { full?: string; native?: string; alternative?: string[] };
                gender?: string;
                age?: string;
                description?: string;
                image?: { large?: string };
              };
            }>;
          };
        };
      };
    };

    const media = json.data?.Media;
    if (!media) return { error: `"${search}" AniList'te bulunamadı.` };

    const characters = (media.characters?.edges || []).map((e) => ({
      role: e.role,
      name: e.node?.name?.full || '',
      nativeName: e.node?.name?.native || '',
      aliases: (e.node?.name?.alternative || []).filter(Boolean).slice(0, 5),
      gender: e.node?.gender || 'unknown',
      age: e.node?.age || '',
      imageUrl: e.node?.image?.large || '',
      bio: (e.node?.description || '').replace(/~!.*?!~/gs, '').slice(0, 450)
    }));

    return {
      title: media.title,
      synonyms: media.synonyms || [],
      genres: media.genres || [],
      siteUrl: media.siteUrl,
      description: (media.description || '').slice(0, 800),
      characters
    };
  }

  private toolGetSeriesBible(ctx: AgentExecutionContext): unknown {
    if (!ctx.seriesId) {
      return { error: 'Aktif bir Seri Hafızası seçili değil.' };
    }
    const bible = this.seriesBrainService.getSeries(ctx.seriesId);
    if (!bible) return { error: 'Seri bulunamadı.' };
    return {
      id: bible.id,
      name: bible.name,
      description: bible.description,
      characters: bible.characters.map((c) => ({
        name: c.name,
        aliases: c.aliases,
        gender: c.gender,
        ageGroup: c.ageGroup,
        personality: c.personality,
        speechStyle: c.speechStyle,
        relations: c.relations,
        visual: c.visual,
        refImageCount: c.refImagePaths.length
      })),
      glossary: bible.glossary.map((g) => ({
        sourceTerm: g.sourceTerm,
        targetTerm: g.targetTerm,
        category: g.category,
        note: g.note
      })),
      locations: bible.locations.map((l) => ({
        name: l.name,
        visualAtmosphere: l.visualAtmosphere,
        paletteNotes: l.paletteNotes
      })),
      documents: bible.documents.map((d) => ({
        title: d.title,
        volumeTag: d.volumeTag,
        chunkCount: d.chunkCount
      }))
    };
  }

  private async toolSearchSeriesRag(
    args: { query: string; topK?: number; volumeTag?: string },
    ctx: AgentExecutionContext
  ): Promise<unknown> {
    if (!ctx.seriesId) return { error: 'Aktif bir Seri Hafızası seçili değil.' };
    const hits = await this.seriesBrainService.queryRag(
      ctx.seriesId,
      args.query || '',
      Math.max(1, Math.min(8, Number(args.topK) || 4)),
      args.volumeTag
    );
    return {
      count: hits.length,
      hits: hits.map((h) => ({
        docTitle: h.docTitle,
        volumeTag: h.volumeTag,
        mode: h.mode,
        score: h.score,
        text: h.text.slice(0, 750)
      }))
    };
  }

  private toolUpsertSeriesCharacters(
    args: { characters?: Array<Partial<SeriesCharacter>> },
    ctx: AgentExecutionContext
  ): unknown {
    if (!ctx.seriesId) return { error: 'Aktif bir Seri Hafızası seçili değil.' };
    const bible = this.seriesBrainService.getSeries(ctx.seriesId);
    if (!bible) return { error: 'Seri bulunamadı.' };

    let added = 0;
    let updated = 0;

    for (const c of args.characters || []) {
      const name = (c.name || '').trim();
      if (!name) continue;

      const existing = bible.characters.find(
        (x) =>
          x.name.toLowerCase() === name.toLowerCase() ||
          x.aliases.some((a) => a.toLowerCase() === name.toLowerCase())
      );

      if (existing) {
        if (Array.isArray(c.aliases) && c.aliases.length > 0) {
          const mergedAliases = new Set(existing.aliases.map((a) => a.trim()).filter(Boolean));
          for (const a of c.aliases) {
            if (typeof a === 'string' && a.trim() && a.trim().toLowerCase() !== existing.name.toLowerCase()) {
              mergedAliases.add(a.trim());
            }
          }
          existing.aliases = Array.from(mergedAliases);
        }
        if (c.gender === 'female' || c.gender === 'male') {
          if (existing.gender === 'unknown') existing.gender = c.gender;
        }
        if (c.ageGroup === 'child' || c.ageGroup === 'young' || c.ageGroup === 'adult' || c.ageGroup === 'mature') {
          existing.ageGroup = c.ageGroup;
        }
        if (c.personality && !existing.personality) existing.personality = c.personality.trim();
        if (c.speechStyle && !existing.speechStyle) existing.speechStyle = c.speechStyle.trim();
        if (Array.isArray(c.relations) && c.relations.length > 0) {
          const existingTargets = new Set(existing.relations.map((r) => r.targetName.toLowerCase()));
          for (const r of c.relations as SeriesCharacterRelation[]) {
            if (r?.targetName && !existingTargets.has(r.targetName.toLowerCase())) {
              existing.relations.push({
                targetName: String(r.targetName).trim(),
                formality: r.formality === 'siz' ? 'siz' : 'sen',
                note: r.note ? String(r.note).trim() : undefined
              });
            }
          }
        }
        if (c.visual) {
          existing.visual = {
            hairColor: existing.visual.hairColor || c.visual.hairColor,
            eyeColor: existing.visual.eyeColor || c.visual.eyeColor,
            outfitColor: existing.visual.outfitColor || c.visual.outfitColor,
            skinTone: existing.visual.skinTone || c.visual.skinTone,
            auraColor: existing.visual.auraColor || c.visual.auraColor,
            notes: existing.visual.notes || c.visual.notes
          };
        }
        updated++;
      } else {
        bible.characters.push({
          id: makeId('chr'),
          name,
          aliases: Array.isArray(c.aliases)
            ? c.aliases.filter((a) => typeof a === 'string' && a.trim()).map((a) => a.trim())
            : [],
          gender: c.gender === 'female' || c.gender === 'male' ? c.gender : 'unknown',
          ageGroup:
            c.ageGroup === 'child' || c.ageGroup === 'young' || c.ageGroup === 'mature'
              ? c.ageGroup
              : 'adult',
          personality: (c.personality || '').trim() || undefined,
          speechStyle: (c.speechStyle || '').trim() || undefined,
          relations: Array.isArray(c.relations)
            ? c.relations
                .filter((r) => r && r.targetName)
                .map((r) => ({
                  targetName: String(r.targetName).trim(),
                  formality: r.formality === 'siz' ? 'siz' : 'sen',
                  note: r.note ? String(r.note).trim() : undefined
                }))
            : [],
          visual: {
            hairColor: c.visual?.hairColor || undefined,
            eyeColor: c.visual?.eyeColor || undefined,
            outfitColor: c.visual?.outfitColor || undefined,
            skinTone: c.visual?.skinTone || undefined,
            auraColor: c.visual?.auraColor || undefined,
            notes: c.visual?.notes || undefined
          },
          refImagePaths: []
        });
        added++;
      }
    }

    if (added > 0 || updated > 0) {
      this.seriesBrainService.saveSeries(bible);
      ctx.seriesUpdated = true;
    }
    return { added, updated, totalCharacters: bible.characters.length };
  }

  private toolAddSeriesGlossary(
    args: { items?: Array<Partial<SeriesGlossaryItem>> },
    ctx: AgentExecutionContext
  ): unknown {
    if (!ctx.seriesId) return { error: 'Aktif bir Seri Hafızası seçili değil.' };
    const bible = this.seriesBrainService.getSeries(ctx.seriesId);
    if (!bible) return { error: 'Seri bulunamadı.' };

    let added = 0;
    for (const g of args.items || []) {
      const src = (g.sourceTerm || '').trim();
      const tgt = (g.targetTerm || '').trim();
      if (!src || !tgt) continue;
      if (bible.glossary.some((x) => x.sourceTerm.toLowerCase() === src.toLowerCase())) continue;
      bible.glossary.push({
        id: makeId('gls'),
        sourceTerm: src,
        targetTerm: tgt,
        category:
          g.category === 'skill' ||
          g.category === 'place' ||
          g.category === 'title' ||
          g.category === 'item'
            ? g.category
            : 'other',
        note: (g.note || '').trim() || undefined
      });
      added++;
    }

    if (added > 0) {
      this.seriesBrainService.saveSeries(bible);
      ctx.seriesUpdated = true;
    }
    return { added, totalGlossary: bible.glossary.length };
  }

  private toolAddSeriesLocations(
    args: { locations?: Array<Partial<SeriesLocation>> },
    ctx: AgentExecutionContext
  ): unknown {
    if (!ctx.seriesId) return { error: 'Aktif bir Seri Hafızası seçili değil.' };
    const bible = this.seriesBrainService.getSeries(ctx.seriesId);
    if (!bible) return { error: 'Seri bulunamadı.' };

    let added = 0;
    for (const loc of args.locations || []) {
      const name = (loc.name || '').trim();
      if (!name) continue;
      if (bible.locations.some((x) => x.name.toLowerCase() === name.toLowerCase())) continue;
      bible.locations.push({
        id: makeId('loc'),
        name,
        visualAtmosphere: (loc.visualAtmosphere || '').trim(),
        paletteNotes: (loc.paletteNotes || '').trim() || undefined
      });
      added++;
    }

    if (added > 0) {
      this.seriesBrainService.saveSeries(bible);
      ctx.seriesUpdated = true;
    }
    return { added, totalLocations: bible.locations.length };
  }

  private async toolDownloadCharacterRefImage(
    args: { characterName: string; imageUrl: string },
    ctx: AgentExecutionContext
  ): Promise<unknown> {
    if (!ctx.seriesId) return { error: 'Aktif bir Seri Hafızası seçili değil.' };
    const bible = this.seriesBrainService.getSeries(ctx.seriesId);
    if (!bible) return { error: 'Seri bulunamadı.' };

    const targetName = (args.characterName || '').trim().toLowerCase();
    const imgUrl = (args.imageUrl || '').trim();
    if (!targetName || !/^https?:\/\//i.test(imgUrl)) {
      return { error: 'Geçerli characterName ve http(s) imageUrl gerekli.' };
    }

    const chr = bible.characters.find(
      (c) =>
        c.name.toLowerCase() === targetName ||
        c.aliases.some((a) => a.toLowerCase() === targetName)
    );
    if (!chr) {
      return { error: `"${args.characterName}" karakteri Seri Hafızasında bulunamadı. Önce karakteri ekleyin.` };
    }

    const res = await this.fetchWithTimeout(
      imgUrl,
      {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
        }
      },
      15000,
      ctx.signal
    );
    if (!res.ok) return { error: `Görsel indirilemedi (HTTP ${res.status})` };

    const ct = (res.headers.get('content-type') || '').toLowerCase();
    if (!ct.startsWith('image/')) {
      return { error: `URL bir görsel değil (content-type: ${ct || 'bilinmiyor'})` };
    }
    const ext = ct.includes('png')
      ? '.png'
      : ct.includes('webp')
        ? '.webp'
        : '.jpg';
    const arrBuf = await res.arrayBuffer();
    if (arrBuf.byteLength > 8 * 1024 * 1024) {
      return { error: 'Görsel 8 MB sınırından büyük.' };
    }

    const savedPath = this.seriesBrainService.saveRefImageBuffer(
      ctx.seriesId,
      chr.name,
      ext,
      Buffer.from(arrBuf)
    );
    chr.refImagePaths = [...chr.refImagePaths, savedPath];
    this.seriesBrainService.saveSeries(bible);
    ctx.seriesUpdated = true;

    return { ok: true, character: chr.name, savedPath };
  }

  private toolReadSubtitles(
    args: { startIndex?: number; count?: number; search?: string },
    ctx: AgentExecutionContext
  ): unknown {
    if (!ctx.subtitles.length) {
      return { total: 0, lines: [], note: 'Açık Dublaj projesinde henüz altyazı segmenti yok.' };
    }
    const search = (args.search || '').trim().toLowerCase();
    let pool = ctx.subtitles;
    if (search) {
      pool = pool.filter(
        (s) =>
          s.originalText.toLowerCase().includes(search) ||
          (s.translatedText || '').toLowerCase().includes(search) ||
          (s.speaker || '').toLowerCase().includes(search)
      );
    }
    const startIdx = Math.max(1, Number(args.startIndex) || 1);
    const count = Math.max(1, Math.min(60, Number(args.count) || 30));
    const slice = search
      ? pool.slice(0, count)
      : pool.slice(startIdx - 1, startIdx - 1 + count);

    return {
      totalSubtitles: ctx.subtitles.length,
      matchedCount: pool.length,
      returnedCount: slice.length,
      lines: slice
    };
  }

  private toolProposeTranslationEdits(
    args: { edits?: Array<{ segmentId: string; newText: string; reason?: string }> },
    ctx: AgentExecutionContext
  ): unknown {
    const byId = new Map(ctx.subtitles.map((s) => [s.id, s]));
    let accepted = 0;

    for (const edit of args.edits || []) {
      const segId = (edit.segmentId || '').trim();
      const newText = (edit.newText || '').trim();
      if (!segId || !newText) continue;
      const orig = byId.get(segId);
      if (!orig) continue;

      ctx.proposedEdits.set(segId, {
        segmentId: segId,
        index: orig.index,
        speaker: orig.speaker,
        originalText: orig.originalText,
        oldText: orig.translatedText || '',
        newText,
        reason: (edit.reason || '').trim() || undefined
      });
      accepted++;
    }

    return { accepted, totalProposed: ctx.proposedEdits.size };
  }

  private async executeTool(
    toolName: string,
    rawArgs: string,
    ctx: AgentExecutionContext
  ): Promise<{ output: unknown; summary: string }> {
    let args: Record<string, unknown> = {};
    try {
      args = rawArgs ? (JSON.parse(rawArgs) as Record<string, unknown>) : {};
    } catch {
      return { output: { error: 'Tool argümanları geçerli JSON değil.' }, summary: 'JSON hatası' };
    }

    switch (toolName) {
      case 'web_search': {
        const out = (await this.toolWebSearch(
          args as { query: string; maxResults?: number },
          ctx.signal
        )) as { results?: unknown[] };
        return {
          output: out,
          summary: `"${String(args['query'] || '')}" → ${out.results?.length ?? 0} sonuç`
        };
      }
      case 'fetch_webpage': {
        const out = (await this.toolFetchWebpage(
          args as { url: string; maxChars?: number },
          ctx.signal
        )) as { length?: number; error?: string };
        return {
          output: out,
          summary: out.error ? out.error : `${out.length ?? 0} karakter okundu`
        };
      }
      case 'search_anilist': {
        const out = (await this.toolSearchAniList(
          args as { query: string; type?: 'ANIME' | 'MANGA' },
          ctx.signal
        )) as { characters?: unknown[]; error?: string };
        return {
          output: out,
          summary: out.error
            ? out.error
            : `${out.characters?.length ?? 0} karakter bulundu`
        };
      }
      case 'get_series_bible': {
        const out = this.toolGetSeriesBible(ctx) as { characters?: unknown[]; glossary?: unknown[]; error?: string };
        return {
          output: out,
          summary: out.error
            ? out.error
            : `${out.characters?.length ?? 0} karakter, ${out.glossary?.length ?? 0} terim`
        };
      }
      case 'search_series_rag': {
        const out = (await this.toolSearchSeriesRag(
          args as { query: string; topK?: number; volumeTag?: string },
          ctx
        )) as { count?: number; error?: string };
        return {
          output: out,
          summary: out.error ? out.error : `${out.count ?? 0} pasaj bulundu`
        };
      }
      case 'upsert_series_characters': {
        const out = this.toolUpsertSeriesCharacters(
          args as { characters?: Array<Partial<SeriesCharacter>> },
          ctx
        ) as { added?: number; updated?: number; error?: string };
        return {
          output: out,
          summary: out.error ? out.error : `+${out.added ?? 0} yeni, ${out.updated ?? 0} güncellendi`
        };
      }
      case 'add_series_glossary': {
        const out = this.toolAddSeriesGlossary(
          args as { items?: Array<Partial<SeriesGlossaryItem>> },
          ctx
        ) as { added?: number; error?: string };
        return {
          output: out,
          summary: out.error ? out.error : `+${out.added ?? 0} terim eklendi`
        };
      }
      case 'add_series_locations': {
        const out = this.toolAddSeriesLocations(
          args as { locations?: Array<Partial<SeriesLocation>> },
          ctx
        ) as { added?: number; error?: string };
        return {
          output: out,
          summary: out.error ? out.error : `+${out.added ?? 0} mekan eklendi`
        };
      }
      case 'download_character_ref_image': {
        const out = (await this.toolDownloadCharacterRefImage(
          args as { characterName: string; imageUrl: string },
          ctx
        )) as { ok?: boolean; character?: string; error?: string };
        return {
          output: out,
          summary: out.error ? out.error : `${out.character} ref görseli indirildi`
        };
      }
      case 'read_subtitles': {
        const out = this.toolReadSubtitles(
          args as { startIndex?: number; count?: number; search?: string },
          ctx
        ) as { returnedCount?: number };
        return {
          output: out,
          summary: `${out.returnedCount ?? 0} satır okundu`
        };
      }
      case 'propose_translation_edits': {
        const out = this.toolProposeTranslationEdits(
          args as { edits?: Array<{ segmentId: string; newText: string; reason?: string }> },
          ctx
        ) as { accepted?: number };
        return {
          output: out,
          summary: `${out.accepted ?? 0} satır için revizyon önerildi`
        };
      }
      default:
        return { output: { error: `Bilinmeyen araç: ${toolName}` }, summary: 'Bilinmeyen araç' };
    }
  }

  async runAgent(req: AgentRunRequest): Promise<AgentRunResult> {
    this.activeAbortController?.abort();
    const controller = new AbortController();
    this.activeAbortController = controller;

    const cfg = this.getLlmConfig();
    const seriesBible = req.seriesId ? this.seriesBrainService.getSeries(req.seriesId) : null;
    const subtitles = Array.isArray(req.subtitles) ? req.subtitles : [];

    const ctx: AgentExecutionContext = {
      seriesId: req.seriesId || null,
      subtitles,
      seriesUpdated: false,
      proposedEdits: new Map(),
      signal: controller.signal
    };

    const systemPrompt = [
      `Sen DubAI Studio'nun internete erişimli AI Araştırma & Çeviri Revizyon Ajanısın. Kullanıcıyla her zaman doğal, kısa ve net Türkçe konuş.`,
      `Görevlerin:`,
      `1) Seri Hafızası (Series Brain) veri toplama: AniList (search_anilist) ve web/wiki araması (web_search, fetch_webpage) ile karakterlerin isimlerini, lakaplarını, cinsiyet/yaş grubunu, kişilik/konuşma tarzını, sen/siz ilişkilerini, saç/göz/kıyafet/ten/aura renklerini, özel terim sözlüğünü ve mekanlarını toplayıp doğrudan Seri Hafızasına kaydedebilirsin (upsert_series_characters, add_series_glossary, add_series_locations). İstenirse AniList'ten gelen karakter görsellerini download_character_ref_image ile indirebilirsin.`,
      `2) Çeviri revizyonu: Açık dublaj projesindeki altyazıları read_subtitles ile okuyup, gerekirse internetten veya search_series_rag'dan terim/espri/hitap doğrulaması yapıp, düzeltmeleri propose_translation_edits aracıyla öner. Kullanıcı arayüzden tek tıkla uygulayacak.`,
      `Kurallar:`,
      `- Seri Hafızasına yazmadan önce mümkünse get_series_bible ile mevcut durumu kontrol et ve tekrar kayıt yapma.`,
      `- Renk, kişilik, konuşma tarzı, notlar ve sözlük Türkçe karşılıklarını Türkçe yaz.`,
      `- Gerçekten bilmediğin renk/detayları uydurma; web'den veya AniList'ten doğrula.`,
      `- Aktif Bağlam:`,
      `  * Aktif Seri: ${seriesBible ? `"${seriesBible.name}" (id: ${seriesBible.id}, ${seriesBible.characters.length} karakter, ${seriesBible.glossary.length} terim, ${seriesBible.documents.length} LN belgesi)` : 'Seçili değil'}`,
      `  * Açık Dublaj Projesi: ${req.projectName ? `"${req.projectName}" (${req.sourceLang || '?'} -> ${req.targetLang || 'tr'}, ${subtitles.length} altyazı satırı)` : 'Yok / Altyazı yok'}`
    ].join('\n');

    const messages: LlmMessage[] = [
      { role: 'system', content: systemPrompt },
      ...(req.messages || []).slice(-14).map((m) => ({
        role: m.role,
        content: m.content
      }))
    ];

    const steps: AgentToolStep[] = [];
    const maxIterations = 10;
    let finalReply = '';

    try {
      for (let iter = 0; iter < maxIterations; iter++) {
        if (controller.signal.aborted) {
          throw new Error('İşlem kullanıcı tarafından iptal edildi.');
        }

        this.emitEvent({
          type: 'status',
          message: iter === 0 ? 'Ajan düşünüyor...' : 'Sonuçlar değerlendiriliyor...'
        });

        const res = await this.fetchWithTimeout(
          cfg.endpoint,
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${cfg.apiKey}`,
              'Content-Type': 'application/json',
              ...cfg.extraHeaders
            },
            body: JSON.stringify({
              model: cfg.model,
              temperature: 0.3,
              messages,
              tools: AGENT_TOOLS,
              tool_choice: 'auto'
            })
          },
          60000,
          controller.signal
        );

        if (!res.ok) {
          const errText = await res.text().catch(() => res.statusText);
          throw new Error(`LLM API hatası (${res.status}): ${errText.slice(0, 240)}`);
        }

        const data = (await res.json()) as {
          choices?: Array<{
            message?: {
              content?: string | null;
              tool_calls?: LlmToolCall[];
            };
          }>;
        };

        const msg = data.choices?.[0]?.message;
        if (!msg) {
          throw new Error('Modelden boş yanıt döndü.');
        }

        const toolCalls = msg.tool_calls || [];
        messages.push({
          role: 'assistant',
          content: msg.content ?? null,
          ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {})
        });

        if (toolCalls.length === 0) {
          finalReply = (msg.content || '').trim();
          break;
        }

        // Execute all tool calls emitted in this turn
        const toolResults = await Promise.all(
          toolCalls.map(async (tc) => {
            const toolName = tc.function?.name || 'unknown';
            const step: AgentToolStep = {
              id: tc.id || makeId('step'),
              toolName,
              label: TOOL_LABELS[toolName] || toolName,
              status: 'running'
            };
            steps.push(step);
            this.emitEvent({ type: 'step', step: { ...step } });

            try {
              const { output, summary } = await this.executeTool(
                toolName,
                tc.function?.arguments || '{}',
                ctx
              );
              step.status = 'done';
              step.summary = summary;
              this.emitEvent({ type: 'step', step: { ...step } });
              return {
                role: 'tool' as const,
                tool_call_id: tc.id,
                name: toolName,
                content: JSON.stringify(output).slice(0, 14000)
              };
            } catch (err) {
              const errMsg = err instanceof Error ? err.message : String(err);
              step.status = 'error';
              step.summary = errMsg.slice(0, 140);
              this.emitEvent({ type: 'step', step: { ...step } });
              return {
                role: 'tool' as const,
                tool_call_id: tc.id,
                name: toolName,
                content: JSON.stringify({ error: errMsg })
              };
            }
          })
        );

        messages.push(...toolResults);
      }

      if (!finalReply) {
        finalReply = 'Araştırma ve işlemler tamamlandı.';
      }

      return {
        reply: finalReply,
        steps,
        seriesUpdated: ctx.seriesUpdated,
        updatedSeriesId: ctx.seriesUpdated ? ctx.seriesId || undefined : undefined,
        proposedEdits: Array.from(ctx.proposedEdits.values())
      };
    } finally {
      if (this.activeAbortController === controller) {
        this.activeAbortController = null;
      }
    }
  }
}
