import assert from 'node:assert/strict';
import { test } from 'node:test';
import { exportJWK, exportPKCS8, generateKeyPair, SignJWT } from 'jose';
import { splitText, voiceSettings } from '../src/tts.js';
import worker from '../src/worker.js';

test('chunking keeps sentence boundaries and preserves a long article and Unicode', () => {
  const sentence = 'あ'.repeat(1_200) + '。';
  assert.deepEqual(splitText(sentence + sentence, 'ja-JP'), [sentence, sentence]);
  const long = '読む😀'.repeat(60_000);
  const chunks = splitText(long, 'ja-JP');
  assert.equal(chunks.join(''), long);
  assert.ok(chunks.every(chunk => Buffer.byteLength(chunk, 'utf8') <= 5_000));
  assert.equal(voiceSettings('日本語の文章です。Phase 2', {}).voice, 'ja-JP-Wavenet-C');
  assert.equal(voiceSettings('An English article that mentions 日本語.', {}).voice, 'en-US-Wavenet-D');
});

function mockBucket() {
  const objects = new Map();
  return {
    async head(key) {
      return objects.get(key)?.metadata ?? null;
    },
    async put(key, value, options) {
      if (options?.onlyIf?.etagDoesNotMatch === '*' && objects.has(key)) return null;
      const body = Buffer.from(value);
      const metadata = {
        size: body.length,
        httpEtag: '"test-etag"',
        httpMetadata: options?.httpMetadata,
      };
      objects.set(key, { body, metadata });
      return metadata;
    },
    async get(key, { range } = {}) {
      const stored = objects.get(key);
      if (!stored) return null;
      return new Response(range
        ? stored.body.subarray(range.offset, range.offset + range.length)
        : stored.body);
    },
  };
}

test('owner-only Inbox, lazy synthesis, retries, cache reuse and byte ranges', async t => {
  const { privateKey, publicKey } = await generateKeyPair('RS256', { extractable: true });
  const issuer = 'https://team.example.test';
  const aud = 'test-aud';
  const owner = 'owner@example.test';
  const key = { ...await exportJWK(publicKey), kid: 'test-key', alg: 'RS256' };
  const tokenFor = (email, audience) => new SignJWT({ email })
    .setProtectedHeader({ alg: 'RS256', kid: key.kid })
    .setIssuer(issuer)
    .setAudience(audience)
    .setExpirationTime('5m')
    .sign(privateKey);
  const [ownerToken, otherToken, wrongAudience] = await Promise.all([
    tokenFor(owner, aud), tokenFor('other@example.test', aud), tokenFor(owner, 'other'),
  ]);
  const audio = Uint8Array.of(252, 11, 24, 42, 91);
  const googleInputs = [];
  const readerUpdates = [];
  let updateStatus = 200;
  let applyUpdate = true;
  const older = {
    id: 'older',
    title: 'Old article',
    location: 'new',
    summary: 'A summary.',
    html_content: '<article><p>English body &amp; entities.</p></article>',
    last_moved_at: '2026-12-01T00:00:00Z',
  };
  const newer = {
    ...older,
    id: 'newer',
    title: 'New article',
    summary: '  \n ',
    last_moved_at: '2026-12-02T00:00:00Z',
  };

  t.mock.method(globalThis, 'fetch', async (input, options) => {
    const url = new URL(input);
    if (url.origin === issuer) return Response.json({ keys: [key] });
    if (url.hostname === 'readwise.io') {
      assert.equal(options.headers.Authorization, 'Token test-reader-token');
      if (options.method === 'PATCH') {
        assert.equal(options.redirect, 'manual');
        const document = [older, newer].find(item => url.pathname === `/api/v3/update/${item.id}/`);
        assert.ok(document);
        const update = JSON.parse(options.body);
        readerUpdates.push(update);
        if (updateStatus !== 200) return new Response(null, { status: updateStatus });
        if (applyUpdate) document.location = update.location;
        return Response.json({ id: document.id });
      }
      const id = url.searchParams.get('id');
      if (id) {
        const results = [older, newer].filter(item => item.id === id);
        if (url.searchParams.get('withHtmlContent') === 'true') return Response.json({ results });
        return Response.json({ results: results.map(({ html_content, ...metadata }) => metadata) });
      }
      assert.equal(url.searchParams.get('location'), 'new');
      assert.equal(url.searchParams.has('withHtmlContent'), false);
      return Response.json(url.searchParams.get('pageCursor')
        ? { results: [older, { ...older, id: 'highlight', parent_id: 'older' }] }
        : { results: [newer], nextPageCursor: 'older-page' });
    }
    if (url.hostname === 'oauth2.googleapis.com') {
      assert.equal(options.method, 'POST');
      assert.ok(options.body.get('assertion'));
      return Response.json({ access_token: 'test-google-token', expires_in: 3_600 });
    }
    assert.equal(url.hostname, 'texttospeech.googleapis.com');
    assert.equal(options.headers.Authorization, 'Bearer test-google-token');
    googleInputs.push(JSON.parse(options.body));
    if (googleInputs.length === 1) return new Response(null, { status: 503 });
    return Response.json({ audioContent: Buffer.from(audio).toString('base64') });
  });

  const env = {
    ACCESS_TEAM_DOMAIN: issuer,
    ACCESS_AUD: aud,
    ACCESS_OWNER_EMAIL: owner,
    ASSETS: { fetch: () => new Response('protected page') },
    AUDIO: mockBucket(),
    READWISE_TOKEN: 'test-reader-token',
    GOOGLE_SERVICE_ACCOUNT: JSON.stringify({
      private_key: await exportPKCS8(privateKey),
      client_email: 'service@example.test',
      private_key_id: 'google-key',
    }),
  };
  const invoke = (path, token = ownerToken, options = {}) => worker.fetch(
    new Request('https://reader.example.test' + path, {
      ...options,
      headers: { ...options.headers, 'Cf-Access-Jwt-Assertion': token },
    }), env,
  );

  assert.equal((await invoke('/', '')).status, 403);
  assert.equal((await invoke('/assets/main.js', otherToken)).status, 403);
  assert.equal((await invoke('/api/inbox', wrongAudience)).status, 403);
  assert.equal(await (await invoke('/')).text(), 'protected page');
  const { articles } = await (await invoke('/api/inbox')).json();
  assert.deepEqual(articles.map(item => item.id), ['older', 'newer']);

  const first = await (await invoke('/api/episodes/older')).json();
  const second = await (await invoke('/api/episodes/newer')).json();
  assert.deepEqual(first.tracks.map(track => track.part), ['title', 'summary', 'body']);
  assert.deepEqual(second.tracks.map(track => track.part), ['title', 'body']);
  assert.equal(googleInputs.length, 0);
  const { url } = first.tracks.at(-1);
  assert.equal((await invoke(url, '')).status, 403);
  assert.equal((await invoke(url)).status, 502);
  const partial = await invoke(url, ownerToken, { headers: { Range: 'bytes=1-2' } });
  assert.equal(partial.status, 206);
  assert.equal(partial.headers.get('Content-Range'), 'bytes 1-2/5');
  assert.deepEqual(new Uint8Array(await partial.arrayBuffer()), audio.slice(1, 3));
  assert.deepEqual(new Uint8Array(await (await invoke(url)).arrayBuffer()), audio);
  assert.equal((await invoke(url, ownerToken, { method: 'HEAD' })).headers.get('Content-Length'), '5');
  assert.equal((await invoke(url, ownerToken, { headers: { Range: 'bytes=25-' } })).status, 416);
  assert.equal(googleInputs.length, 2);
  assert.equal(googleInputs[1].input.text, 'English body & entities.');
  env.TTS_VOICE_EN = 'en-US-Wavenet-F';
  const changed = await (await invoke('/api/episodes/older')).json();
  assert.notEqual(changed.tracks.at(-1).url, url);
  assert.equal((await invoke(changed.tracks.at(-1).url)).status, 200);
  assert.equal(googleInputs.at(-1).voice.name, 'en-US-Wavenet-F');

  const move = (id, location, token = ownerToken) => invoke(`/api/episodes/${id}`, token, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ location }),
  });
  assert.equal((await move('older', 'later', otherToken)).status, 403);
  assert.equal((await move('older', 'feed')).status, 400);
  assert.equal(readerUpdates.length, 0);

  updateStatus = 429;
  assert.equal((await move('older', 'later')).status, 503);
  assert.equal(older.location, 'new');
  updateStatus = 200;
  applyUpdate = false;
  assert.equal((await move('older', 'later')).status, 409);
  assert.equal(older.location, 'new');
  applyUpdate = true;
  assert.deepEqual(await (await move('older', 'later')).json(), { location: 'later' });
  assert.equal(older.location, 'later');
  assert.equal((await move('older', 'later')).status, 200);
  assert.equal((await move('older', 'archive')).status, 409);
  assert.equal((await invoke('/api/episodes/older')).status, 404);
  assert.deepEqual(await (await move('newer', 'archive')).json(), { location: 'archive' });
  assert.equal(newer.location, 'archive');
  assert.deepEqual(readerUpdates, [
    { location: 'later' }, { location: 'later' }, { location: 'later' }, { location: 'archive' },
  ]);
  assert.deepEqual((await (await invoke('/api/inbox')).json()).articles, []);
});
