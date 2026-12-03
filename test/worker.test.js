import assert from 'node:assert/strict';
import { test } from 'node:test';
import { exportJWK, exportPKCS8, generateKeyPair, SignJWT } from 'jose';
import { createSynthesizer, detectLanguage, splitText, voiceSettings } from '../src/tts.js';
import worker from '../src/worker.js';

test('chunking keeps sentence boundaries and preserves a long article and Unicode', () => {
  const sentence = 'あ'.repeat(1_200) + '。';
  assert.deepEqual(splitText(sentence + sentence, 'ja-JP'), [sentence, sentence]);
  const long = '読む😀'.repeat(60_000);
  const chunks = splitText(long, 'ja-JP');
  assert.equal(chunks.join(''), long);
  assert.ok(chunks.every(chunk => Buffer.byteLength(chunk, 'utf8') <= 5_000));
  assert.equal(detectLanguage('日本語の文章です。Phase 2'), 'ja-JP');
  assert.equal(detectLanguage('An English article that mentions 日本語.'), 'en-US');
  assert.equal(voiceSettings('ja-JP', {}).voice, 'ja-JP-Chirp3-HD-Charon');
  assert.equal(voiceSettings('en-US', {}).voice, 'en-US-Chirp3-HD-Charon');
});

test('Chirp retries a rejected long sentence with shorter sentences and the same voice', async t => {
  const first = '図書館では必要な資料を整理して、利用者が情報を見つけやすくします';
  const long = Array(4).fill(first).join('、') + '。';
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (_, options) => {
    requests.push(JSON.parse(options.body));
    if (requests.length === 1) {
      return Response.json({ error: { message: 'This request contains sentences that are too long.' } }, { status: 400 });
    }
    return Response.json({ audioContent: 'AQID' });
  });
  const synthesize = createSynthesizer({}, async () => 'token');
  const settings = voiceSettings('ja-JP', {}, 'Vindemiatrix');
  assert.deepEqual((await synthesize(long, 'ja-JP', settings)).bytes, Uint8Array.of(1, 2, 3));
  assert.equal(requests.length, 2);
  assert.equal(requests[0].input.text, long);
  assert.deepEqual(requests[1].voice, requests[0].voice);
  const repaired = requests[1].input.text;
  const sentences = repaired.split('。').filter(sentence => sentence.trim());
  assert.ok(sentences.length > 1 && sentences.every(sentence => Buffer.byteLength(sentence + '。') <= 180));
  const prose = text => text.replace(/[、。\s]/gu, '');
  assert.equal(prose(repaired), prose(long));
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
    url: 'https://read.readwise.io/read/older',
    title: 'Old article',
    location: 'new',
    summary: 'A summary.',
    html_content: '<article><p>English body &amp; entities.</p></article>',
    last_moved_at: '2026-12-01T00:00:00Z',
  };
  const newer = {
    ...older,
    id: 'newer',
    url: 'https://publisher.example.test/newer',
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
  assert.equal(first.readerUrl, older.url);
  assert.equal(first.summarySource, 'reader');
  assert.deepEqual(first.tracks.map(track => track.part), ['title', 'summary']);
  assert.equal(second.readerUrl, 'https://read.readwise.io/new/read/newer');
  assert.equal(second.summarySource, 'none');
  assert.deepEqual(second.tracks, []);
  assert.equal(googleInputs.length, 0);
  const legacy = 'a'.repeat(64);
  await env.AUDIO.put(`episodes/${legacy}.json`, JSON.stringify({
    tracks: [{ part: 'body', key: 'legacy', text: 'A previously cached article body.' }],
  }));
  assert.equal((await invoke(`/api/audio/${legacy}/0`)).status, 404);
  await env.AUDIO.put('audio/legacy.mp3', audio);
  assert.equal((await invoke(`/api/audio/${legacy}/0`)).status, 404);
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
  assert.equal(googleInputs[1].input.text, 'A summary.');
  assert.equal(googleInputs[1].voice.name, 'en-US-Chirp3-HD-Charon');
  assert.deepEqual(googleInputs[1].audioConfig, { audioEncoding: 'MP3' });
  env.TTS_VOICE_EN = 'en-US-Wavenet-F';
  const changed = await (await invoke('/api/episodes/older')).json();
  assert.notEqual(changed.tracks.at(-1).url, url);
  assert.equal((await invoke(changed.tracks.at(-1).url)).status, 200);
  assert.equal(googleInputs.at(-1).voice.name, 'en-US-Wavenet-F');
  assert.equal(googleInputs.at(-1).audioConfig.speakingRate, 1);
  await env.AUDIO.put(`episodes/${legacy}.json`, JSON.stringify({
    tracks: [{ part: 'summary', key: 'legacy-summary', text: 'An older summary.' }],
    settings: voiceSettings('en-US', { TTS_VOICE_EN: 'en-US-Wavenet-D' }),
  }));
  assert.equal((await invoke(`/api/audio/${legacy}/0`)).status, 200);
  assert.equal(googleInputs.at(-1).voice.name, 'en-US-Wavenet-D');

  const inferences = [];
  env.AI = {
    async run(model, options) {
      inferences.push({ model, input: JSON.parse(options.messages[1].content), options });
      return { choices: [{ message: { content: '{"types":["news","analysis"],"summary":"Generated summary."}' } }] };
    },
  };
  older.html_content = `<p>${'Long English article. '.repeat(12_000)}The end.</p>`;
  const generated = await (await invoke('/api/episodes/older')).json();
  assert.equal(generated.summarySource, 'generated');
  assert.deepEqual(generated.tracks.map(track => track.part), ['title', 'summary']);
  assert.equal(inferences.length, 1);
  assert.equal(inferences[0].model, '@cf/openai/gpt-oss-120b');
  assert.match(inferences[0].input.body, /^Long English article\..*\[Part of the article was omitted for length\.\].*The end\.$/s);
  assert.equal(inferences[0].input.language, 'English');
  assert.equal((await (await invoke('/api/episodes/older')).json()).version, generated.version);
  assert.equal(inferences.length, 1);
  const beforePrefetch = googleInputs.length;
  for (const track of generated.tracks) {
    assert.equal((await invoke(track.url, ownerToken, { headers: { Range: 'bytes=0-0' } })).status, 206);
  }
  // The title may reuse previously generated audio; the summary uses the generated prose.
  assert.deepEqual(googleInputs.slice(beforePrefetch).map(input => input.input.text), ['Old article', 'Generated summary.']);

  env.SUMMARY_MODEL = '@cf/openai/gpt-oss-20b';
  await invoke('/api/episodes/older');
  assert.equal(inferences.at(-1).model, env.SUMMARY_MODEL);
  older.html_content = '<p>A changed article.</p>';
  await invoke('/api/episodes/older');
  assert.equal(inferences.length, 3);

  older.html_content = '';
  assert.equal((await (await invoke('/api/episodes/older')).json()).summarySource, 'reader');
  assert.equal(inferences.length, 3);
  older.html_content = '<p>Yet another revision.</p>';
  env.SUMMARY_TIMEOUT_MS = 5;
  env.AI.run = () => new Promise(() => {});
  assert.equal((await (await invoke('/api/episodes/older')).json()).summarySource, 'reader');
  env.AI.run = async () => ({ response: 'Invalid JSON' });
  assert.equal((await (await invoke('/api/episodes/newer')).json()).summarySource, 'none');
  newer.html_content = '<p>日本語の本文で、要約の言語を確認します。</p>';
  env.AI.run = async () => ({ response: { types: ['news'], summary: 'This is the wrong language.' } });
  assert.equal((await (await invoke('/api/episodes/newer')).json()).summarySource, 'none');
  newer.html_content = '<p>English body.</p>';
  env.AI.run = async () => ({ response: { types: ['release'], summary: 'It works again.' } });
  assert.equal((await (await invoke('/api/episodes/newer')).json()).summarySource, 'generated');

  const requestedLanguages = [];
  env.AI.run = async (_model, options) => {
    const { language } = JSON.parse(options.messages[1].content);
    requestedLanguages.push(language);
    return { response: { types: ['news'], summary: language === 'Japanese' ? '日本語にした要約です。' : 'Translated summary.' } };
  };
  const localized = await (await invoke('/api/episodes/newer?summaryLanguage=ja-JP&voiceJa=Kore&voiceEn=Orus')).json();
  assert.equal(localized.summarySource, 'generated');
  for (const track of localized.tracks) assert.equal((await invoke(track.url)).status, 200);
  assert.deepEqual(googleInputs.slice(-2).map(input => [input.input.text, input.voice.name]), [
    ['New article', 'en-US-Chirp3-HD-Orus'],
    ['日本語にした要約です。', 'ja-JP-Chirp3-HD-Kore'],
  ]);
  const newVoice = await (await invoke('/api/episodes/newer?summaryLanguage=ja-JP&voiceJa=Aoede&voiceEn=Orus')).json();
  assert.notEqual(newVoice.version, localized.version);
  assert.equal((await invoke(newVoice.tracks[1].url)).status, 200);
  assert.equal(googleInputs.at(-1).voice.name, 'ja-JP-Chirp3-HD-Aoede');
  assert.deepEqual(requestedLanguages, ['Japanese']);
  assert.equal((await (await invoke('/api/episodes/newer?summaryLanguage=ja-JP&voiceJa=Kore&voiceEn=Orus')).json()).version, localized.version);

  newer.html_content = '<p>日本語の記事本文です。</p>';
  const english = await (await invoke('/api/episodes/newer?summaryLanguage=en-US&voiceEn=Puck')).json();
  assert.equal((await invoke(english.tracks[1].url)).status, 200);
  assert.equal(googleInputs.at(-1).voice.name, 'en-US-Chirp3-HD-Puck');
  assert.deepEqual(requestedLanguages, ['Japanese', 'English']);
  env.AI.run = async () => ({ response: 'Invalid JSON' });
  const fallback = await (await invoke('/api/episodes/older?summaryLanguage=ja-JP&voiceEn=Orus')).json();
  assert.equal(fallback.summarySource, 'reader');
  assert.equal((await invoke(fallback.tracks[1].url)).status, 200);
  assert.equal(googleInputs.at(-1).voice.name, 'en-US-Chirp3-HD-Orus');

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
