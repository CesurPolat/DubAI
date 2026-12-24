import { dialog } from 'electron';
import * as fs from 'fs';
import * as path from 'path';
import type { SeriesRegistry } from './series-registry';
import { tokenizeText } from './series-brain.utils';
import type {
  SeriesProfile,
  WikiNodeSummary,
  WikiSearchHit,
  WikiEpisodeChapterSpec,
  WikiEpisodeBlueprint,
  SeriesVisualCatalogHit
} from './series-brain.types';

function* readWikiRecords(wikiPath: string): Generator<{ title: string; wikitext: string }, void> {
  let raw: string;
  try {
    raw = fs.readFileSync(wikiPath, 'utf-8');
  } catch (error) {
    throw new Error('Wiki dosyası okunamadı. Dosyayı yeniden bağlayın ve erişim izinlerini kontrol edin.', { cause: error });
  }
  let skipped = 0;
  let accepted = 0;
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const record = JSON.parse(line);
      if (record?.is_redirect === true) continue;
      if (typeof record?.title === 'string' && typeof record.wikitext === 'string') {
        accepted++;
        yield { title: record.title.trim(), wikitext: record.wikitext };
        continue;
      }
    } catch {
      // A malformed line does not invalidate the rest of the export.
    }
    skipped++;
  }
  if (skipped) console.warn(`[SeriesBrain] Skipped ${skipped} malformed Wiki records`, wikiPath);
  if (skipped && !accepted) throw new Error('Wiki dosyasında geçerli kayıt bulunamadı. Geçerli bir Wiki JSONL dışa aktarımı bağlayın.');
}

export function parseWikiGenderFromWikitext(wt: string): 'female' | 'male' | 'unknown' {
  const m = wt.match(/\|\s*(?:gender|sex)\s*=\s*([^\n|}\]]+)/i);
  if (!m) return 'unknown';
  const val = m[1]
    .replace(/\{\{[^}]*\}\}/g, ' ')
    .replace(/\[\[(?:[^|\]]+\|)?([^\]]+)\]\]/g, '$1')
    .replace(/<[^>]+>/g, ' ')
    .toLowerCase();
  if (/\bfemale\b/.test(val)) return 'female';
  if (/\bmale\b/.test(val)) return 'male';
  return 'unknown';
}

export function parseWikiEpisodeCharacters(charactersSection: string): string[] {
  const nonSpeakingMarkers = new Set([
    'cameo', 'silent', 'no dialogue', 'unvoiced', 'non-speaking',
    'mentioned', 'mentioned only', 'pictured', 'portrait', 'corpse', 'statue'
  ]);
  const characters: string[] = [];
  const seen = new Set<string>();
  const linkPattern = /\[\[([^\]\r\n]+)\]\]/g;

  for (const line of charactersSection.split(/\r?\n/)) {
    if (!/^\s*\*/.test(line)) continue;
    const [link] = line.matchAll(linkPattern);
    if (!link) continue;

    const outsideLinks = line.replace(linkPattern, ' ');
    const hasNonSpeakingMarker = Array.from(outsideLinks.matchAll(/\(([^()]*)\)/g)).some(
      ([, markers]) => markers.split(/[,;]/).some(
        (marker) => nonSpeakingMarkers.has(marker.trim().toLowerCase().replace(/\s+/g, ' '))
      )
    );
    if (hasNonSpeakingMarker) continue;

    const [target, display] = link[1].split('|');
    let name = target;
    if (target.includes('#')) {
      name = display ?? (target.split('#').pop() || target);
    }
    const cleanName = name.trim();
    const key = cleanName.toLowerCase();
    if (!cleanName || seen.has(key)) continue;
    seen.add(key);
    characters.push(cleanName);
  }
  return characters;
}

export class SeriesWikiService {
  private readonly visualCatalogCache = new Map<
    string,
    {
      manifestPath: string;
      rootDir: string;
      entries: Array<{
        name: string;
        group: string;
        relPath: string;
        wikiPages: string[];
        searchHaystack: string;
      }>;
    }
  >();
  private readonly wikiGraphCache = new Map<
    string,
    {
      wikiJsonlPath: string;
      nodesByLowerTitle: Map<string, WikiNodeSummary>;
    }
  >();
  private readonly wikiEpisodesCache = new Map<string, { path: string; episodes: WikiEpisodeBlueprint[] }>();

  constructor(private readonly registry: SeriesRegistry) {}

  invalidateCatalogCaches(seriesId: string): void {
    this.wikiGraphCache.delete(seriesId);
    this.wikiEpisodesCache.delete(seriesId);
    this.visualCatalogCache.delete(seriesId);
  }

  async selectWikiFile(seriesId: string): Promise<SeriesProfile | null> {
    const series = this.registry.getSeries(seriesId);
    if (!series) return null;
    const res = await dialog.showOpenDialog({
      title: 'Wiki JSONL Dosyası Seç (.jsonl)',
      properties: ['openFile'],
      filters: [{ name: 'Wiki JSONL', extensions: ['jsonl', 'json'] }]
    });
    if (res.canceled || !res.filePaths[0]) return null;
    if (readWikiRecords(res.filePaths[0]).next().done) {
      throw new Error('Wiki dosyasında geçerli kayıt bulunamadı. Geçerli bir Wiki JSONL dışa aktarımı bağlayın.');
    }
    series.visualCatalog = {
      rootDir: series.visualCatalog?.rootDir || '',
      manifestPath: series.visualCatalog?.manifestPath || '',
      wikiJsonlPath: res.filePaths[0]
    };
    return this.registry.saveSeries(series);
  }

  async selectVisualCatalogDir(seriesId: string): Promise<SeriesProfile | null> {
    const series = this.registry.getSeries(seriesId);
    if (!series) return null;
    const res = await dialog.showOpenDialog({
      title: 'Görsel Katalog Klasörünü Seç',
      properties: ['openDirectory']
    });
    if (res.canceled || !res.filePaths[0]) return null;
    const rootDir = res.filePaths[0];
    const candidates = ['indirme-kaydi.json', 'manifest.json', 'catalog.json'];
    let manifestPath = '';
    for (const c of candidates) {
      const p = path.join(rootDir, c);
      if (fs.existsSync(p)) {
        manifestPath = p;
        break;
      }
    }
    series.visualCatalog = {
      rootDir,
      manifestPath,
      wikiJsonlPath: series.visualCatalog?.wikiJsonlPath
    };
    return this.registry.saveSeries(series);
  }

  searchWiki(
    seriesId: string,
    query = '',
    type: 'all' | 'character' | 'location' = 'all',
    limit = 24
  ): WikiSearchHit[] {
    const series = this.registry.getSeries(seriesId);
    if (!series) throw new Error('Seri profili bulunamadı veya okunamadı. Seri dosyasını kontrol edin.');
    const nodes = this.loadWikiGraph(series, true);
    if (nodes.size === 0) return [];

    const q = (query || '').trim().toLowerCase();
    const scored: Array<{ node: WikiNodeSummary; score: number }> = [];

    for (const node of nodes.values()) {
      if (type === 'character' && !node.isCharacter) continue;
      if (type === 'location' && !node.isLocation) continue;

      let score = 0;
      if (!q) {
        score =
          (node.isCharacter ? 10 : node.isLocation ? 6 : 2) +
          (node.appearance ? 5 : 0) +
          (node.personality ? 4 : 0) +
          Math.min(node.relations.length, 6);
      } else {
        const lt = node.title.toLowerCase();
        const aliasHit = node.aliases.some((a) => a.toLowerCase().includes(q));
        if (lt === q) score += 30;
        else if (lt.startsWith(q)) score += 20;
        else if (lt.includes(q)) score += 14;
        else if (aliasHit) score += 12;
        else if (node.summary.toLowerCase().includes(q) || node.appearance.toLowerCase().includes(q)) {
          score += 5;
        }
      }
      if (score <= 0) continue;
      scored.push({ node, score });
    }

    scored.sort((a, b) => b.score - a.score || a.node.title.localeCompare(b.node.title));

    return scored.slice(0, limit).map(({ node }) => {
      const kind = node.isLocation && !node.isCharacter ? 'location' : 'portrait';
      const catHit = this.searchVisualCatalog(seriesId, [node.title, ...node.aliases.slice(0, 2)], 1, kind)[0];
      return {
        title: node.title,
        aliases: node.aliases,
        gender: node.gender,
        type: node.isCharacter ? 'character' : node.isLocation ? 'location' : 'other',
        appearance: node.appearance,
        personality: node.personality,
        summary: node.summary,
        relations: node.relations.slice(0, 8),
        refImagePath: catHit?.path
      };
    });
  }

  /**
   * Builds canonical cast list directly from Wiki characters for Anime character analysis.
   */
  buildAnimeCastContext(seriesId: string): Array<{
    name: string;
    aliases: string[];
    gender: 'female' | 'male' | 'unknown';
    ageGroup: string;
    personality?: string;
    speechStyle?: string;
    preferredVoice?: string;
  }> {
    const series = this.registry.getSeries(seriesId);
    if (!series) return [];
    const wikiNodes = this.loadWikiGraph(series);
    if (wikiNodes.size === 0) return [];

    const chars = Array.from(wikiNodes.values())
      .filter((n) => n.isCharacter)
      .map((n) => ({
        node: n,
        richness:
          (n.appearance ? 3 : 0) +
          (n.personality ? 3 : 0) +
          (n.gender !== 'unknown' ? 2 : 0) +
          Math.min(n.relations.length, 6) +
          Math.min(n.aliases.length, 4)
      }))
      .sort((a, b) => b.richness - a.richness || a.node.title.localeCompare(b.node.title))
      .slice(0, 60);

    return chars.map(({ node }) => ({
      name: node.title,
      aliases: node.aliases,
      gender: node.gender,
      ageGroup: 'adult',
      ...(node.personality ? { personality: node.personality } : {})
    }));
  }

  /**
   * Builds compact cast + location hints directly from Wiki for Manga VLM scene analyzer.
   */
  buildMangaSceneHints(seriesId: string): {
    seriesName: string;
    castList: string;
    locList: string;
  } | null {
    const series = this.registry.getSeries(seriesId);
    if (!series) return null;
    const wikiNodes = this.loadWikiGraph(series);

    const topChars = Array.from(wikiNodes.values())
      .filter((n) => n.isCharacter)
      .map((n) => ({
        node: n,
        richness:
          (n.appearance ? 5 : 0) +
          (n.gender !== 'unknown' ? 2 : 0) +
          Math.min(n.relations.length, 6) +
          Math.min(n.aliases.length, 4)
      }))
      .sort((a, b) => b.richness - a.richness || a.node.title.localeCompare(b.node.title))
      .slice(0, 35);

    const castList = topChars
      .map(({ node }) => {
        const aliasPart = node.aliases.length > 0 ? ` [${node.aliases.slice(0, 2).join('/')}]` : '';
        const traits = [
          node.gender !== 'unknown' ? node.gender : '',
          node.appearance ? node.appearance.slice(0, 90) : node.summary.slice(0, 70)
        ]
          .filter(Boolean)
          .join(', ');
        return `- ${node.title}${aliasPart}${traits ? `: ${traits}` : ''}`;
      })
      .join('\n');

    const topLocs = Array.from(wikiNodes.values())
      .filter((n) => n.isLocation && !n.isCharacter)
      .sort((a, b) => b.summary.length - a.summary.length)
      .slice(0, 20)
      .map((n) => n.title)
      .join(', ');

    return {
      seriesName: series.name,
      castList,
      locList: topLocs
    };
  }

  private loadVisualCatalogEntries(series: SeriesProfile): Array<{
    name: string;
    group: string;
    relPath: string;
    wikiPages: string[];
    searchHaystack: string;
  }> {
    const cfg = series.visualCatalog;
    if (!cfg?.manifestPath || !cfg?.rootDir || !fs.existsSync(cfg.manifestPath)) {
      return [];
    }
    const cached = this.visualCatalogCache.get(series.id);
    if (cached && cached.manifestPath === cfg.manifestPath && cached.rootDir === cfg.rootDir) {
      return cached.entries;
    }
    try {
      const raw = JSON.parse(fs.readFileSync(cfg.manifestPath, 'utf-8')) as Array<{
        name?: string;
        group?: string;
        path?: string;
        status?: string;
        wiki_pages?: string[];
      }>;
      if (!Array.isArray(raw)) return [];

      const entries: Array<{
        name: string;
        group: string;
        relPath: string;
        wikiPages: string[];
        searchHaystack: string;
      }> = [];

      for (const item of raw) {
        if (item.status && item.status !== 'verified') continue;
        const relPath = (item.path || '').trim();
        if (!relPath) continue;
        const lowerPath = relPath.toLowerCase();
        // Only static color images (skip GIFs and B&W manga panels)
        if (!/\.(png|jpe?g|webp)$/i.test(lowerPath)) continue;
        const group = (item.group || '').trim();
        const lowerGroup = group.toLowerCase();
        if (
          lowerGroup.includes('gif') ||
          lowerGroup.includes('manga') ||
          lowerPath.startsWith('07-gif') ||
          lowerPath.startsWith('09-manga') ||
          lowerPath.startsWith('01-haritalar') ||
          lowerPath.startsWith('02-amblemler')
        ) {
          continue;
        }
        const name = (item.name || path.basename(relPath)).trim();
        const wikiPages = Array.isArray(item.wiki_pages)
          ? item.wiki_pages.filter((w): w is string => typeof w === 'string')
          : [];
        const searchHaystack = `${name} ${wikiPages.join(' ')} ${group}`.toLowerCase();
        entries.push({ name, group, relPath, wikiPages, searchHaystack });
      }

      this.visualCatalogCache.set(series.id, {
        manifestPath: cfg.manifestPath,
        rootDir: cfg.rootDir,
        entries
      });
      return entries;
    } catch {
      return [];
    }
  }

  /**
   * Searches the series' linked color visual catalog (e.g. anime frames, character portraits,
   * location art, LN color illustrations) by character/location/keyword terms.
   */
  searchVisualCatalog(
    seriesId: string,
    queryTerms: string[],
    maxResults = 3,
    preferGroup?: 'portrait' | 'location' | 'scene'
  ): SeriesVisualCatalogHit[] {
    const series = this.registry.getSeries(seriesId);
    if (!series?.visualCatalog) return [];
    const entries = this.loadVisualCatalogEntries(series);
    if (entries.length === 0) return [];

    const cleanedTerms = Array.from(
      new Set(
        queryTerms
          .map((t) => (t || '').trim().toLowerCase())
          .filter((t) => t.length >= 2)
      )
    );
    if (cleanedTerms.length === 0) return [];

    const tokens = Array.from(new Set(tokenizeText(cleanedTerms.join(' '))));
    const scored: SeriesVisualCatalogHit[] = [];

    for (const ent of entries) {
      let score = 0;
      const lowerPages = ent.wikiPages.map((p) => p.toLowerCase());
      const lowerName = ent.name.toLowerCase();
      const lowerGroup = ent.group.toLowerCase();

      for (const term of cleanedTerms) {
        if (lowerPages.some((p) => p === term)) {
          score += 8;
        } else if (lowerPages.some((p) => p.includes(term) || term.includes(p))) {
          score += 4.5;
        }
        if (lowerName.includes(term.replace(/\s+/g, '_')) || lowerName.includes(term.replace(/\s+/g, '-'))) {
          score += 5;
        } else if (lowerName.includes(term)) {
          score += 3.5;
        }
      }

      for (const tok of tokens) {
        if (tok.length >= 3 && ent.searchHaystack.includes(tok)) {
          score += 1;
        }
      }

      if (score < 4.5) continue;

      // Group priority weighting for color consistency
      if (preferGroup === 'portrait') {
        if (lowerGroup.includes('portre')) score += 4;
        else if (lowerGroup.includes('anime')) score += 2.5;
        else if (lowerGroup.includes('light novel')) score += 1.5;
      } else if (preferGroup === 'location') {
        if (lowerGroup.includes('konum')) score += 5;
        else if (lowerGroup.includes('anime')) score += 2;
      } else {
        if (lowerGroup.includes('anime')) score += 3;
        else if (lowerGroup.includes('konum')) score += 2.5;
        else if (lowerGroup.includes('portre')) score += 2;
        else if (lowerGroup.includes('light novel')) score += 1.5;
      }

      const fullPath = path.join(series.visualCatalog.rootDir, ent.relPath);
      if (!fs.existsSync(fullPath)) continue;

      scored.push({
        path: fullPath,
        label: ent.wikiPages[0] ? `${ent.wikiPages[0]} (${ent.group})` : `${ent.name} (${ent.group})`,
        group: ent.group,
        score
      });
    }

    scored.sort((a, b) => b.score - a.score);
    const deduped: SeriesVisualCatalogHit[] = [];
    const seen = new Set<string>();
    for (const hit of scored) {
      if (seen.has(hit.path)) continue;
      seen.add(hit.path);
      deduped.push(hit);
      if (deduped.length >= maxResults) break;
    }
    return deduped;
  }

  private cleanWikiText(raw: string): string {
    if (!raw) return '';
    return raw
      .replace(/<ref[^>]*>[\s\S]*?<\/ref>/gi, '')
      .replace(/<ref[^/>]*\/>/gi, '')
      .replace(/<!--[\s\S]*?-->/g, '')
      .replace(/\{\{Sidenote\|([^}]+)\}\}/gi, '($1)')
      .replace(/\{\{Hidden\|[^|]*\|([^}]+)\}\}/gi, '')
      .replace(/\{\{[^{}]*\}\}/g, '')
      .replace(/\[\[(?:File|Image|Category):[^\]]+\]\]/gi, '')
      .replace(/\[\[[^|\]]+\|([^\]]+)\]\]/g, '$1')
      .replace(/\[\[([^\]]+)\]\]/g, '$1')
      .replace(/'{2,3}/g, '')
      .replace(/<br\s*\/?>/gi, ', ')
      .replace(/<[^>]+>/g, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  private parseWikiAliases(wt: string): string[] {
    const out: string[] = [];
    const seen = new Set<string>();
    const fieldMatches = wt.matchAll(
      /^\|\s*(?:nickname|epithet|alias|aliases)\s*=\s*([\s\S]*?)(?=\n\||\n\}\}|$)/gim
    );
    for (const fm of fieldMatches) {
      const cleaned = this.cleanWikiText(fm[1]);
      for (const rawPart of cleaned.split(/,|;|\/|\n/)) {
        const part = rawPart.replace(/\([^)]*\)/g, '').trim();
        if (part.length < 2 || part.length > 42) continue;
        const lower = part.toLowerCase();
        if (seen.has(lower)) continue;
        seen.add(lower);
        out.push(part);
        if (out.length >= 8) return out;
      }
    }
    return out;
  }

  private parseWikiGender(wt: string): 'female' | 'male' | 'unknown' {
    return parseWikiGenderFromWikitext(wt);
  }

  loadWikiGraph(series: SeriesProfile, reportReadError = false): Map<string, WikiNodeSummary> {
    const wikiPath = series.visualCatalog?.wikiJsonlPath;
    if (!wikiPath) return new Map();
    const cached = this.wikiGraphCache.get(series.id);
    if (cached && cached.wikiJsonlPath === wikiPath && fs.existsSync(wikiPath)) {
      return cached.nodesByLowerTitle;
    }

    const nodes = new Map<string, WikiNodeSummary>();

    try {
      for (const { title, wikitext: wt } of readWikiRecords(wikiPath)) {
        if (!title || title.includes('/') || wt.length < 80) continue;

        const cats = Array.from(wt.matchAll(/\[\[Category:([^|\]]+)/gi)).map((m) =>
          m[1].trim().toLowerCase()
        );
        const isCharacter =
          cats.includes('characters') ||
          /\{\{\s*(?:Infobox[ _]Character|Character[ _]Infobox)/i.test(wt);
        const isLocation =
          cats.includes('locations') ||
          cats.includes('continents') ||
          cats.includes('countries') ||
          cats.includes('cities') ||
          cats.includes('villages');

        const aliases = isCharacter ? this.parseWikiAliases(wt) : [];
        const gender = isCharacter ? this.parseWikiGender(wt) : 'unknown';

        // Extract Appearance section
        const appMatch = wt.match(/==\s*Appearance\s*==([\s\S]*?)(?=\n==[^=]|$)/i);
        const appearance = appMatch ? this.cleanWikiText(appMatch[1]).slice(0, 480) : '';

        // Extract Personality section
        const persMatch = wt.match(/==\s*Personality\s*==([\s\S]*?)(?=\n==[^=]|$)/i);
        const personality = persMatch ? this.cleanWikiText(persMatch[1]).slice(0, 420) : '';

        // Extract intro summary
        const introRaw = wt.split(/\n==/)[0] || '';
        const summary = this.cleanWikiText(introRaw).slice(0, 360);

        // Extract family/relation links from | family ... = lines
        const relations: Array<{ targetTitle: string; relationLabel: string }> = [];
        const famMatches = wt.matchAll(
          /^\|\s*family(?:\s*\d+)?\s*=\s*([\s\S]*?)(?=\n\||\n\}\}|$)/gim
        );
        for (const fm of famMatches) {
          const block = fm[1];
          const relLines = block.split(/\r?\n/);
          for (const rl of relLines) {
            const linkMatch = rl.match(/\[\[([^|\]]+)(?:\|[^\]]+)?\]\]/);
            if (!linkMatch) continue;
            const targetTitle = linkMatch[1].trim();
            const labelMatch = rl.match(/\(([^)]+)\)/);
            const relationLabel = labelMatch ? this.cleanWikiText(labelMatch[1]).slice(0, 40) : 'Family';
            if (targetTitle && !relations.some((r) => r.targetTitle.toLowerCase() === targetTitle.toLowerCase())) {
              relations.push({ targetTitle, relationLabel });
            }
          }
        }

        nodes.set(title.toLowerCase(), {
          title,
          aliases,
          gender,
          isCharacter,
          isLocation,
          appearance,
          personality,
          summary,
          relations
        });
      }

      this.wikiGraphCache.set(series.id, { wikiJsonlPath: wikiPath, nodesByLowerTitle: nodes });
    } catch (error) {
      if (reportReadError) throw error;
      console.warn('[SeriesBrain] Could not load linked Wiki graph', wikiPath, error);
    }
    return nodes;
  }

  findWikiNode(
    nodes: Map<string, WikiNodeSummary>,
    query: string,
    preferType?: 'character' | 'location'
  ): WikiNodeSummary | null {
    const q = (query || '').trim().toLowerCase();
    if (q.length < 2) return null;
    const exact = nodes.get(q);
    if (exact) return exact;

    let best: { node: WikiNodeSummary; score: number } | null = null;

    const qTokens = tokenizeText(q).filter((t) => t.length >= 3);
    for (const [lt, node] of nodes.entries()) {
      let score = 0;
      if (lt.startsWith(q + ' ') || lt.endsWith(' ' + q)) score += 12;
      else if (lt.includes(q)) score += 8;
      else if (q.includes(lt) && lt.length >= 4) score += 7;
      else if (node.aliases.some((a) => a.toLowerCase() === q)) score += 11;
      else if (node.aliases.some((a) => a.toLowerCase().includes(q) || (a.length >= 4 && q.includes(a.toLowerCase())))) {
        score += 7;
      } else if (qTokens.length > 0) {
        const hits = qTokens.filter((t) => lt.includes(t)).length;
        if (hits === qTokens.length) score += 6;
        else if (hits > 0 && hits / qTokens.length >= 0.6) score += 3.5;
      }
      if (score <= 0) continue;
      if (preferType === 'character' && node.isCharacter) score += 3;
      if (preferType === 'location' && node.isLocation) score += 3;
      if (!best || score > best.score) {
        best = { node, score };
      }
    }
    return best && best.score >= 6 ? best.node : null;
  }

  relationMatchesClue(relationLabel: string, clueText: string): boolean {
    const r = relationLabel.toLowerCase();
    const c = clueText.toLowerCase();
    const groups: Array<[RegExp, RegExp]> = [
      [/father|dad/, /father|dad|baba|parent|ebeveyn|anne.?baba|family|aile/],
      [/mother|mom|stepmother/, /mother|mom|anne|parent|ebeveyn|anne.?baba|family|aile/],
      [/grandfather/, /grandfather|grandpa|dede|büyükbaba|family|aile/],
      [/grandmother/, /grandmother|grandma|büyükanne|nine|family|aile/],
      [/sister/, /sister|kız kardeş|abla|kardeş|family|aile/],
      [/brother/, /brother|abi|erkek kardeş|kardeş|family|aile/],
      [/wife|spouse/, /wife|spouse|eş|karı/],
      [/husband/, /husband|spouse|eş|koca/],
      [/son|child/, /son|oğul|çocuk|child/],
      [/daughter|child/, /daughter|kız|çocuk|child/]
    ];
    for (const [relRx, clueRx] of groups) {
      if (relRx.test(r) && clueRx.test(c)) return true;
    }
    return false;
  }

  private cleanWikiMarkup(raw: string): string {
    return (raw || '')
      .replace(/<ref[^>]*>[\s\S]*?<\/ref>/gi, ' ')
      .replace(/<ref[^>]*\/>/gi, ' ')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\[\[[^\]|]+\|([^\]]+)\]\]/g, '$1')
      .replace(/\[\[([^\]]+)\]\]/g, '$1')
      .replace(/'''?/g, '')
      .replace(/\{\{[^}]+\}\}/g, ' ')
      .replace(/[ \t]+/g, ' ')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  private parseAdaptationSpecs(
    adaptationRaw: string,
    availableVolumeTags: string[]
  ): { volumeTags: string[]; chapterSpecs: WikiEpisodeChapterSpec[] } {
    const cleaned = (adaptationRaw || '')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\[\[([^\]|]+)(?:\|[^\]]+)?\]\]/g, '$1')
      .trim();
    if (!cleaned || /anime\s*original|filler|none|n\/a/i.test(cleaned)) {
      return { volumeTags: [], chapterSpecs: [] };
    }

    const resolveMatchingVolTag = (volNum: number): string | undefined => {
      const patterns = [
        new RegExp(`^vol(?:ume)?\\.?\\s*0*${volNum}$`, 'i'),
        new RegExp(`\\bvol(?:ume)?\\.?\\s*0*${volNum}\\b`, 'i')
      ];
      for (const pat of patterns) {
        const hit = availableVolumeTags.find((t) => pat.test(t.trim()));
        if (hit) return hit;
      }
      return `Vol ${volNum}`;
    };

    const volumeTags: string[] = [];
    const chapterSpecs: WikiEpisodeChapterSpec[] = [];
    const lines = cleaned.split(/\n+/).map((l) => l.trim()).filter(Boolean);

    for (const line of lines) {
      const volMatch = line.match(/(?:Light\s+Novel\s+)?Vol(?:ume)?\.?\s*(\d+)/i);
      const volumeNum = volMatch ? Number(volMatch[1]) : undefined;
      const volumeTagHint = volumeNum !== undefined ? resolveMatchingVolTag(volumeNum) : undefined;
      if (volumeTagHint && !volumeTags.includes(volumeTagHint)) {
        volumeTags.push(volumeTagHint);
      }

      const chapters: WikiEpisodeChapterSpec['chapters'] = [];
      if (/\bprologue\b/i.test(line)) {
        chapters.push({ type: 'prologue', label: 'Prologue' });
      }
      if (/\bside[\s-]*story\b/i.test(line)) {
        chapters.push({ type: 'side', label: 'Side Story' });
      }
      if (/\bextra\s+chapter\b/i.test(line)) {
        chapters.push({ type: 'extra', label: 'Extra Chapter' });
      }
      if (/\binterlude\b/i.test(line)) {
        chapters.push({ type: 'interlude', label: 'Interlude' });
      }
      if (/\bepilogue\b/i.test(line)) {
        chapters.push({ type: 'epilogue', label: 'Epilogue' });
      }

      const rangeMatches = Array.from(line.matchAll(/chapters?\s*(\d+)\s*(?:[-–—to]+\s*(\d+))?/gi));
      for (const m of rangeMatches) {
        const start = Number(m[1]);
        const end = m[2] ? Number(m[2]) : start;
        if (Number.isFinite(start) && Number.isFinite(end) && end >= start && end - start <= 15) {
          for (let n = start; n <= end; n++) {
            chapters.push({ type: 'chapter', num: n, label: `Chapter ${n}` });
          }
        }
      }

      if (volumeNum !== undefined || chapters.length > 0) {
        chapterSpecs.push({ volumeNum, volumeTagHint, chapters });
      }
    }

    return { volumeTags, chapterSpecs };
  }

  listWikiEpisodes(seriesId: string): WikiEpisodeBlueprint[] {
    const series = this.registry.getSeries(seriesId);
    if (!series) return [];
    const wikiPath = (series.visualCatalog?.wikiJsonlPath || '').trim();
    if (!wikiPath || !fs.existsSync(wikiPath)) return [];

    const cached = this.wikiEpisodesCache.get(series.id);
    if (cached && cached.path === wikiPath) {
      return cached.episodes;
    }

    const availableVolumeTags = Array.from(
      new Set((series.documents || []).map((d) => (d.volumeTag || '').trim()).filter(Boolean))
    );

    const episodes: WikiEpisodeBlueprint[] = [];
    try {
      for (const { title, wikitext: wt } of readWikiRecords(wikiPath)) {
        if (!title || !/\{\{Infobox Anime Episode/i.test(wt)) continue;

        const infoboxStart = wt.search(/\{\{Infobox Anime Episode/i);
        const infoboxSlice = wt.slice(infoboxStart, infoboxStart + 2500);
        const seasonMatch = infoboxSlice.match(/\|\s*season\s*=\s*(\d+)/i);
        const episodeMatch = infoboxSlice.match(/\|\s*episode\s*=\s*(\d+)/i);
        if (!seasonMatch || !episodeMatch) continue;

        const season = Number(seasonMatch[1]);
        const episode = Number(episodeMatch[1]);
        if (!Number.isFinite(season) || !Number.isFinite(episode)) continue;

        const adaptMatch = infoboxSlice.match(/\|\s*adaptation\s*=\s*([^\n}]+)/i);
        const adaptationRaw = adaptMatch ? adaptMatch[1].trim() : '';

        const plotMatch =
          wt.match(/==\s*Plot\s*==([\s\S]*?)(?:\n==[^=]|$)/i) ||
          wt.match(/==\s*Synopsis\s*==([\s\S]*?)(?:\n==[^=]|$)/i);
        const plot = plotMatch ? this.cleanWikiMarkup(plotMatch[1]).slice(0, 1200) : '';

        const charsMatch = wt.match(/==\s*Characters\s*==([\s\S]*?)(?:\n==[^=]|$)/i);
        const characters = parseWikiEpisodeCharacters(charsMatch?.[1] ?? '');

        const { volumeTags, chapterSpecs } = this.parseAdaptationSpecs(
          adaptationRaw,
          availableVolumeTags
        );
        const key = `S${season}E${String(episode).padStart(2, '0')}`;
        episodes.push({
          key,
          season,
          episode,
          title,
          adaptationRaw: this.cleanWikiMarkup(adaptationRaw),
          volumeTags,
          chapterSpecs,
          plot,
          characters
        });
      }
    } catch (err) {
      console.warn('[SeriesBrain] Failed to parse wiki episodes:', err);
      return [];
    }

    episodes.sort((a, b) => a.season - b.season || a.episode - b.episode);
    this.wikiEpisodesCache.set(series.id, { path: wikiPath, episodes });
    return episodes;
  }
}
