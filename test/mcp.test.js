import assert from 'node:assert/strict';
import { test } from 'node:test';
import { handleMcp } from '../src/mcp.js';

const url = 'https://player.example.com/mcp';
const article = { id: 'article-1', title: 'An article', readerUrl: 'https://read.readwise.io/read/article-1' };
const finished = { ...article, completedAt: '2026-12-15T00:00:00.000Z' };
const version = 'a'.repeat(64);
const audioKey = 'audio/track.mp3';
const originalKey = `episode-originals/${version}/revision.txt`;
const historyEntry = {
  key: 'playback/history/' + article.id,
  customMetadata: { version, completedAt: finished.completedAt },
};
const episode = {
  customMetadata: { articleId: article.id },
  async json() {
    return { details: article, originalKey, tracks: [{ key: 'track', text: 'Text from narration' }] };
  },
};

function playbackEnv({ cached = true, state = 'paused' } = {}) {
  const records = new Map([
    ['playback/current', { async json() { return { id: article.id, version, state }; } }],
    [historyEntry.key, historyEntry],
    [`episodes/${version}.json`, episode],
    [originalKey, { async text() { return 'Text from original'; } }],
  ]);
  if (cached) records.set(audioKey, { size: 300 });
  return {
    AUDIO: {
      async get(key) { return records.get(key); },
      async head(key) { return records.get(key); },
      async list({ prefix }) {
        return { objects: [...records.entries()].filter(([key]) => key.startsWith(prefix)).map(([, entry]) => entry) };
      },
    },
  };
}

function post(body, extraHeaders, env = playbackEnv()) {
  return handleMcp(new Request(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...extraHeaders },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  }), env);
}

function rpc(method, params) {
  return post({ jsonrpc: '2.0', id: 1, method, params });
}

function call(name, args) {
  return rpc('tools/call', { name, arguments: args });
}

test('MCP negotiates the supplied supported version and accepts the initialized notification', async () => {
  const params = { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'Test', version: '1' } };
  const response = await rpc('initialize', params);
  const message = await response.json();
  assert.equal(message.id, 1);
  assert.equal(message.result.protocolVersion, '2025-06-18');
  assert.deepEqual(message.result.capabilities, { tools: {} });
  assert.equal(response.headers.get('Mcp-Session-Id'), null);
  assert.equal(response.headers.get('Cache-Control'), 'private, no-store');

  const fallback = await rpc('initialize', { ...params, protocolVersion: '9999-01-01' });
  assert.equal((await fallback.json()).result.protocolVersion, '2025-11-25');
  const notification = await post({ jsonrpc: '2.0', method: 'notifications/initialized' }, {
    'MCP-Protocol-Version': '2025-06-18',
  });
  assert.equal(notification.status, 202);
  assert.equal(await notification.text(), '');
});

test('MCP lists the three read-only tools with schemas', async () => {
  const response = await rpc('tools/list');
  const { result } = await response.json();
  assert.deepEqual(result.tools.map(tool => tool.name), [
    'list_listening_history', 'get_current_article', 'get_article_details',
  ]);
  assert.ok(result.tools.every(tool => tool.annotations.readOnlyHint));
  assert.deepEqual(result.tools[2].inputSchema.properties.source.enum, ['narration', 'original']);
});

test('MCP returns playback metadata and requested article text', async () => {
  let response = await call('list_listening_history', { limit: 1 });
  assert.deepEqual((await response.json()).result.structuredContent, { articles: [finished] });

  response = await call('get_current_article');
  assert.deepEqual((await response.json()).result.structuredContent, { article: { ...article, state: 'paused' } });

  response = await post({
    jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'get_current_article' },
  }, {}, playbackEnv({ state: 'finished' }));
  assert.deepEqual((await response.json()).result.structuredContent, { article: { ...article, state: 'finished' } });

  for (const source of ['narration', 'original']) {
    response = await call('get_article_details', { article_id: article.id, source });
    const { result } = await response.json();
    assert.deepEqual(result.structuredContent, { ...article, text: `Text from ${source}` });
    assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
  }

  response = await post({
    jsonrpc: '2.0', id: 2, method: 'tools/call',
    params: { name: 'get_article_details', arguments: { article_id: article.id, source: 'original' } },
  }, {}, playbackEnv({ cached: false }));
  assert.deepEqual((await response.json()).result, {
    isError: true, content: [{ type: 'text', text: 'The article is unavailable.' }],
  });
});

test('MCP validates tool arguments and JSON-RPC messages', async () => {
  for (const response of [
    await call('list_listening_history', { limit: 0 }),
    await call('list_listening_history', { limit: 1.5 }),
    await call('get_article_details', { article_id: article.id, source: 'summary' }),
    await call('get_current_article', { extra: true }),
    await call('get_current_article', null),
    await call('unknown'),
  ]) {
    assert.equal((await response.json()).error.code, -32602);
  }
  assert.equal((await (await rpc('unknown')).json()).error.code, -32601);
  assert.equal((await (await post('{')).json()).error.code, -32700);
  assert.equal((await (await post([{ jsonrpc: '2.0', id: 2, method: 'ping' }])).json()).error.code, -32600);
  assert.deepEqual(await (await rpc('ping')).json(), { jsonrpc: '2.0', id: 1, result: {} });
});

test('MCP rejects invalid origins, content headers, versions, and oversized bodies', async () => {
  const ping = { jsonrpc: '2.0', id: 1, method: 'ping' };
  assert.equal((await post(ping, { Origin: 'https://other.example.com' })).status, 403);
  assert.equal((await post(ping, { Origin: 'null' })).status, 403);
  assert.equal((await post(ping, { Origin: 'https://player.example.com' })).status, 200);
  assert.equal((await post(ping, { 'Content-Type': 'text/plain' })).status, 415);
  assert.equal((await post(ping, { Accept: 'application/json' })).status, 406);
  assert.equal((await post(ping, { Accept: 'application/json, text/event-stream;q=0' })).status, 406);
  assert.equal((await post(ping, { 'MCP-Protocol-Version': 'bad' })).status, 400);
  assert.equal((await post(' '.repeat(65_537))).status, 413);
  const get = await handleMcp(new Request(url), playbackEnv());
  assert.equal(get.status, 405);
  assert.equal(get.headers.get('Allow'), 'POST');
});
