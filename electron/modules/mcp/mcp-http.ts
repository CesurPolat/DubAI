import type { IncomingMessage, ServerResponse } from 'http';
import type { JsonRpcOutcome, JsonRpcRequest, JsonRpcResponse, McpServerStatus } from './mcp.types';

interface McpHttpContext {
  getStatus(): McpServerStatus;
  deleteSession(sessionId: string): void;
  handleMessage(message: JsonRpcRequest, sessionId: string): Promise<JsonRpcOutcome>;
}

export async function handleMcpHttpRequest(
  req: IncomingMessage,
  res: ServerResponse,
  context: McpHttpContext
): Promise<void> {
  setCorsHeaders(res);

  const method = (req.method || 'GET').toUpperCase();
  const urlPath = (req.url || '/').split('?')[0];

  if (method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  if (urlPath === '/health' && method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        ok: true,
        server: 'dubai-studio',
        version: '1.0.0',
        ...context.getStatus()
      })
    );
    return;
  }

  if (urlPath !== '/mcp') {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found. Use POST /mcp or GET /health.' }));
    return;
  }

  if (method === 'DELETE') {
    const sid = String(req.headers['mcp-session-id'] || '');
    if (sid) context.deleteSession(sid);
    res.writeHead(204);
    res.end();
    return;
  }

  if (method === 'GET') {
    // Streamable HTTP allows 405 if server does not offer a standalone GET SSE stream
    res.writeHead(405, { 'Content-Type': 'application/json', Allow: 'POST, DELETE, OPTIONS' });
    res.end(JSON.stringify({ error: 'Method Not Allowed. Use POST /mcp for JSON-RPC.' }));
    return;
  }

  if (method !== 'POST') {
    res.writeHead(405, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Method Not Allowed' }));
    return;
  }
  await handleJsonRpcPost(req, res, context.handleMessage);
}

function setCorsHeaders(res: ServerResponse): void {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Content-Type, Accept, Mcp-Session-Id, MCP-Protocol-Version'
  );
  res.setHeader('Access-Control-Expose-Headers', 'Mcp-Session-Id');
}

async function handleJsonRpcPost(
  req: IncomingMessage,
  res: ServerResponse,
  handleMessage: (message: JsonRpcRequest, sessionId: string) => Promise<JsonRpcOutcome>
): Promise<void> {
  let rawBody = '';
  try {
    rawBody = await readBody(req);
  } catch (err) {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: (err as Error).message }));
    return;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    const errResp: JsonRpcResponse = {
      jsonrpc: '2.0',
      id: null,
      error: { code: -32700, message: 'Parse error: invalid JSON' }
    };
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(errResp));
    return;
  }

  const incomingSessionId = String(req.headers['mcp-session-id'] || '').trim();

  if (Array.isArray(parsed)) {
    const responses: JsonRpcResponse[] = [];
    let createdSessionId: string | null = null;
    for (const item of parsed) {
      const outcome = await handleMessage(item as JsonRpcRequest, incomingSessionId);
      if (outcome.sessionId) createdSessionId = outcome.sessionId;
      if (outcome.response) responses.push(outcome.response);
    }
    if (createdSessionId) {
      res.setHeader('Mcp-Session-Id', createdSessionId);
    }
    if (responses.length === 0) {
      res.writeHead(202);
      res.end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(responses));
    return;
  }

  const outcome = await handleMessage(parsed as JsonRpcRequest, incomingSessionId);
  if (outcome.sessionId) {
    res.setHeader('Mcp-Session-Id', outcome.sessionId);
  }
  if (!outcome.response) {
    res.writeHead(202);
    res.end();
    return;
  }
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(outcome.response));
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    const MAX_BYTES = 10 * 1024 * 1024;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_BYTES) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf-8')));
    req.on('error', reject);
  });
}
