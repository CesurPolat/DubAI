import type { McpTool, McpToolArguments, McpToolHandlerContext } from '../mcp.types';

export const seriesTools: McpTool[] = [
  {
    name: 'list_series',
    description:
      'List all Series Brain profiles (Wiki-first anime/manga knowledge graph, visual catalog, and LN RAG docs).',
    inputSchema: {
      type: 'object',
      properties: {}
    },
    handler: (context) => context.seriesBrainService.listSeries()
  },
  {
    name: 'get_series',
    description:
      'Read a Series Brain profile (Wiki JSONL path, visual catalog config, and indexed LN documents).',
    inputSchema: {
      type: 'object',
      properties: {
        seriesId: { type: 'string', description: 'Series ID from list_series.' }
      },
      required: ['seriesId']
    },
    handler: (context, args) => toolGetSeries(context, String(args['seriesId'] || ''))
  },
  {
    name: 'create_series',
    description: 'Create a new Wiki-first Series Brain profile and live-sync the UI.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Series name.' },
        description: { type: 'string', description: 'Optional short description.' }
      },
      required: ['name']
    },
    handler: (context, args) =>
      toolCreateSeries(
        context,
        String(args['name'] || ''),
        typeof args['description'] === 'string' ? args['description'] : ''
      )
  },
  {
    name: 'search_series_wiki',
    description:
      'Search characters and locations directly in the series linked Wiki JSONL (returns gender, appearance, personality, relations, and visual catalog ref image).',
    inputSchema: {
      type: 'object',
      properties: {
        seriesId: { type: 'string' },
        query: { type: 'string', description: 'Optional search term (empty returns top characters/locations).' },
        type: { type: 'string', enum: ['all', 'character', 'location'] },
        limit: { type: 'number', description: 'Max hits (1-50, default 15).' }
      },
      required: ['seriesId']
    },
    handler: (context, args) => toolSearchSeriesWiki(context, args)
  },
  {
    name: 'search_series_rag',
    description:
      'Search indexed Light Novel documents in a Series Brain using hybrid/BM25 RAG.',
    inputSchema: {
      type: 'object',
      properties: {
        seriesId: { type: 'string' },
        query: { type: 'string' },
        topK: { type: 'number', description: 'Number of hits (1-15, default 5).' },
        volumeTag: { type: 'string', description: 'Optional volume tag filter.' }
      },
      required: ['seriesId', 'query']
    },
    handler: (context, args) => toolSearchSeriesRag(context, args)
  }
];

export const mangaStateTool: McpTool = {
  name: 'get_manga_state',
  description:
    'Inspect Manga Colorization Studio chapters, page statuses, linked series, and character/style lock metadata.',
  inputSchema: {
    type: 'object',
    properties: {}
  },
  handler: (context) => toolGetMangaState(context)
};

function toolGetSeries(context: McpToolHandlerContext, seriesId: string): unknown {
  const series = context.seriesBrainService.getSeries(seriesId);
  if (!series) throw new Error(`Seri bulunamadı: ${seriesId}`);
  return series;
}

function toolCreateSeries(context: McpToolHandlerContext, name: string, description = ''): unknown {
  const clean = name.trim();
  if (!clean) throw new Error('Seri adı boş olamaz.');
  const created = context.seriesBrainService.createSeries(clean, description);
  context.emitSync({ scope: 'series', seriesId: created.id, reason: `MCP created series ${clean}` });
  return created;
}

function toolSearchSeriesWiki(context: McpToolHandlerContext, args: McpToolArguments): unknown {
  const seriesId = String(args['seriesId'] || '').trim();
  if (!seriesId) throw new Error('seriesId zorunludur.');
  const query = typeof args['query'] === 'string' ? args['query'] : '';
  const type =
    args['type'] === 'character' || args['type'] === 'location' ? args['type'] : 'all';
  const limit = Math.max(1, Math.min(50, Number(args['limit']) || 15));
  const hits = context.seriesBrainService.searchWiki(seriesId, query, type, limit);
  return { seriesId, query, type, count: hits.length, hits };
}

async function toolSearchSeriesRag(context: McpToolHandlerContext, args: McpToolArguments): Promise<unknown> {
  const seriesId = String(args['seriesId'] || '').trim();
  const query = String(args['query'] || '').trim();
  const topK = Math.max(1, Math.min(15, Number(args['topK']) || 5));
  const volumeTag = typeof args['volumeTag'] === 'string' ? args['volumeTag'] : undefined;

  if (!seriesId || !query) throw new Error('seriesId ve query zorunludur.');
  const hits = await context.seriesBrainService.queryRag(seriesId, query, topK, volumeTag);
  return { seriesId, query, count: hits.length, hits };
}

function toolGetMangaState(context: McpToolHandlerContext): unknown {
  const raw = context.mangaService.loadState();
  if (!raw) return { chapters: [], activeChapterId: null };
  const parsed = JSON.parse(raw) as {
    activeChapterId?: string;
    chapters?: Array<{
      id: string;
      name: string;
      seriesId?: string;
      volumeTag?: string;
      pages?: Array<{
        id: string;
        fileName: string;
        status?: string;
        colorizedPath?: string;
        originalPath?: string;
      }>;
    }>;
  };

  return {
    activeChapterId: parsed.activeChapterId || null,
    chapters: (parsed.chapters || []).map((ch) => ({
      id: ch.id,
      name: ch.name,
      seriesId: ch.seriesId || null,
      volumeTag: ch.volumeTag || null,
      pageCount: ch.pages?.length || 0,
      pages: (ch.pages || []).map((pg) => ({
        id: pg.id,
        fileName: pg.fileName,
        status: pg.status || 'idle',
        originalPath: pg.originalPath || null,
        colorizedPath: pg.colorizedPath || null
      }))
    }))
  };
}
