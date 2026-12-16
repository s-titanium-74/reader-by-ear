import { articleDetails, currentArticle, listHistory } from './playback.js';

const protocolVersions = ['2025-11-25', '2025-06-18'];
const headers = { 'Cache-Control': 'private, no-store' };
const maxBodyBytes = 64 * 1024;
const readOnly = { readOnlyHint: true };
const tools = [
  {
    name: 'list_listening_history',
    description: 'List finished articles whose audio is still cached, newest completion first. Use limit 1 for the most recently finished article.',
    inputSchema: {
      type: 'object',
      properties: { limit: { type: 'integer', minimum: 1 } },
      additionalProperties: false,
    },
    annotations: readOnly,
  },
  {
    name: 'get_current_article',
    description: 'Get the selected article and its playing, paused, or finished state, if its audio is available.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: readOnly,
  },
  {
    name: 'get_article_details',
    description: 'Read an available article. Use narration for what the player read aloud or original for details from the original article. Cite its title and Reader URL in your answer.',
    inputSchema: {
      type: 'object',
      properties: {
        article_id: { type: 'string', minLength: 1 },
        source: { type: 'string', enum: ['narration', 'original'] },
      },
      required: ['article_id', 'source'],
      additionalProperties: false,
    },
    annotations: readOnly,
  },
];

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function rpcError(id, code, message, status = 200) {
  return Response.json({ jsonrpc: '2.0', id, error: { code, message } }, { status, headers });
}

function rpcResult(id, result) {
  return Response.json({ jsonrpc: '2.0', id, result }, { headers });
}

function toolResult(data) {
  return { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data };
}

function toolError(text) {
  return { isError: true, content: [{ type: 'text', text }] };
}

async function readJson(request) {
  if (!request.body) throw new SyntaxError('Missing request body');
  const reader = request.body.getReader();
  const bytes = new Uint8Array(maxBodyBytes);
  let length = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (length + value.length > bytes.length) {
      await reader.cancel();
      return undefined;
    }
    bytes.set(value, length);
    length += value.length;
  }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, length)));
}

function acceptsMcpContent(header) {
  const types = new Set();
  for (const range of (header ?? '').split(',')) {
    const [type, ...parameters] = range.toLowerCase().split(';').map(part => part.trim());
    const quality = parameters.find(parameter => parameter.startsWith('q='));
    if (!quality || Number(quality.slice(2)) > 0) types.add(type);
  }
  return types.has('application/json') && types.has('text/event-stream');
}

function validArguments(name, args) {
  const tool = tools.find(tool => tool.name === name);
  if (!tool || !isObject(args)) return false;
  if (Object.keys(args).some(key => !Object.hasOwn(tool.inputSchema.properties, key))) return false;
  if (name === 'list_listening_history' && Object.hasOwn(args, 'limit')) {
    return Number.isSafeInteger(args.limit) && args.limit >= 1;
  }
  if (name === 'get_article_details') {
    return typeof args.article_id === 'string' && args.article_id.trim().length > 0
      && tool.inputSchema.properties.source.enum.includes(args.source);
  }
  return true;
}

async function callTool(env, name, args) {
  switch (name) {
    case 'list_listening_history':
      return toolResult({ articles: await listHistory(env, args.limit) });
    case 'get_current_article':
      return toolResult({ article: await currentArticle(env) });
    case 'get_article_details': {
      const article = await articleDetails(env, args.article_id, args.source);
      return article ? toolResult(article) : toolError('The article is unavailable.');
    }
  }
}

export async function handleMcp(request, env) {
  const origin = request.headers.get('Origin');
  if (origin !== null && origin !== new URL(request.url).origin) {
    return new Response('Forbidden origin', { status: 403, headers });
  }
  if (request.method !== 'POST') {
    return new Response(null, { status: 405, headers: { ...headers, Allow: 'POST' } });
  }
  const protocolVersion = request.headers.get('MCP-Protocol-Version');
  if (protocolVersion !== null && !protocolVersions.includes(protocolVersion)) {
    return new Response('Unsupported MCP protocol version', { status: 400, headers });
  }
  if (request.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    return new Response('Expected application/json', { status: 415, headers });
  }
  if (!acceptsMcpContent(request.headers.get('Accept'))) {
    return new Response('Expected application/json and text/event-stream in Accept', { status: 406, headers });
  }

  let message;
  try {
    message = await readJson(request);
  } catch {
    return rpcError(null, -32700, 'Parse error', 400);
  }
  if (message === undefined) {
    return new Response('Request body too large', { status: 413, headers });
  }
  if (!isObject(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string'
    || message.method.length === 0 || Object.hasOwn(message, 'result') || Object.hasOwn(message, 'error')) {
    return rpcError(null, -32600, 'Invalid Request', 400);
  }
  const { id, method, params } = message;
  if (id !== undefined && typeof id !== 'string' && !Number.isFinite(id)) {
    return rpcError(null, -32600, 'Invalid Request', 400);
  }
  if (params !== undefined && !isObject(params)) {
    return rpcError(id ?? null, -32602, 'Invalid params', 400);
  }
  if (id === undefined) {
    return new Response(null, { status: 202, headers });
  }

  switch (method) {
    case 'initialize': {
      if (typeof params?.protocolVersion !== 'string' || !isObject(params.capabilities)
        || typeof params.clientInfo?.name !== 'string' || typeof params.clientInfo.version !== 'string') {
        return rpcError(id, -32602, 'Invalid initialization parameters');
      }
      return rpcResult(id, {
        protocolVersion: protocolVersions.includes(params.protocolVersion) ? params.protocolVersion : protocolVersions[0],
        capabilities: { tools: {} },
        serverInfo: { name: 'reader-by-ear', version: '1.0.0' },
        instructions: 'Resolve the article using the current article or listening history. Answer from the requested article text and include its title and Reader URL.',
      });
    }
    case 'ping':
      return rpcResult(id, {});
    case 'tools/list':
      return rpcResult(id, { tools });
    case 'tools/call': {
      const name = params?.name;
      const args = params && Object.hasOwn(params, 'arguments') ? params.arguments : {};
      if (!validArguments(name, args)) return rpcError(id, -32602, 'Unknown tool or invalid tool arguments');
      try {
        return rpcResult(id, await callTool(env, name, args));
      } catch {
        console.error(JSON.stringify({ event: 'mcp_tool_failed', tool: name }));
        return rpcResult(id, toolError('The tool could not retrieve playback data.'));
      }
    }
    default:
      return rpcError(id, -32601, 'Method not found');
  }
}
