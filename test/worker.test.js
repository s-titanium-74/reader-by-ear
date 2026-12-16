import assert from 'node:assert/strict';
import { test } from 'node:test';
import { exportJWK, exportPKCS8, generateKeyPair, SignJWT } from 'jose';
import { prepareEpisode, trackKey } from '../src/audio.js';
import { hash } from '../src/hash.js';
import { articleDetails, currentArticle, historyManifest, listHistory, recordPlayback } from '../src/playback.js';
import { playbackPreferences } from '../src/preferences.js';
import { getNarrationSummary } from '../src/summary.js';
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

test('WaveNet reads the original text when the shorter Chirp retry is also rejected', async t => {
  const requests = [];
  const warn = t.mock.method(console, 'warn', () => {});
  t.mock.method(globalThis, 'fetch', async (_, options) => {
    requests.push(JSON.parse(options.body));
    const reason = {
      1: 'This request contains sentences that are too long.',
      2: 'The payload size is invalid.',
    }[requests.length];
    return reason ? Response.json({
      error: { status: 'INVALID_ARGUMENT', message: reason + ' Private narration.' },
    }, { status: 400 }) : Response.json({ audioContent: 'AQID' });
  });
  const text = '新しい研究施設では地域の利用者からの質問に対応しています、'.repeat(12) + 'という報告です。';
  const synthesize = createSynthesizer({}, async () => 'token');
  const settings = voiceSettings('ja-JP', {}, 'Kore');
  assert.deepEqual((await synthesize(text, 'ja-JP', settings)).bytes, Uint8Array.of(1, 2, 3));
  assert.deepEqual(requests.map(request => request.voice.name), [
    'ja-JP-Chirp3-HD-Kore', 'ja-JP-Chirp3-HD-Kore', 'ja-JP-Wavenet-C',
  ]);
  assert.notEqual(requests[1].input.text, text);
  assert.equal(requests[2].input.text, text);
  const logs = warn.mock.calls.map(call => call.arguments[1]);
  assert.deepEqual(logs.map(log => [log.attempt, log.googleStatus, log.reason]), [
    ['original', 'INVALID_ARGUMENT', 'sentence-too-long'],
    ['shorter-sentences', 'INVALID_ARGUMENT', 'input-size'],
  ]);
  assert.equal(logs[0].inputBytes, Buffer.byteLength(text));
  assert.ok(logs[1].longestSentenceBytes < logs[0].longestSentenceBytes);
  assert.doesNotMatch(JSON.stringify(logs), /Private narration/);
});

function mockBucket() {
  const objects = new Map();
  let version = 0;
  return {
    async head(key) {
      return objects.get(key)?.metadata ?? null;
    },
    async put(key, value, options) {
      const condition = options?.onlyIf;
      if (condition?.etagDoesNotMatch === '*' && objects.has(key)) return null;
      if (condition?.etagMatches && condition.etagMatches !== objects.get(key)?.metadata.etag) return null;
      const body = Buffer.from(value);
      const etag = String(++version);
      const metadata = {
        key,
        size: body.length,
        etag,
        httpEtag: `"${etag}"`,
        httpMetadata: options?.httpMetadata,
        customMetadata: options?.customMetadata,
      };
      objects.set(key, { body, metadata });
      return metadata;
    },
    async get(key, { range } = {}) {
      const stored = objects.get(key);
      if (!stored) return null;
      return Object.assign(new Response(range
        ? stored.body.subarray(range.offset, range.offset + range.length)
        : stored.body), stored.metadata);
    },
    async list({ prefix, cursor }) {
      const keys = [...objects.keys()].filter(key => key.startsWith(prefix) && (!cursor || key > cursor)).sort();
      const page = keys.slice(0, 2);
      return {
        objects: page.map(key => objects.get(key).metadata),
        truncated: keys.length > page.length,
        cursor: page.at(-1),
      };
    },
    async delete(keys) {
      for (const key of [keys].flat()) objects.delete(key);
    },
  };
}

test('Luna uses the OpenRouter secret, caches by model, and falls back to Reader on failure', async t => {
  const requests = [];
  const article = { id: 'summary-fixture', title: 'Article', body: 'Original article body.', summary: 'Reader fallback.' };
  const env = {
    AUDIO: mockBucket(),
    AI: {
      async run(model) {
        assert.equal(model, '@cf/openai/gpt-oss-120b');
        return { response: { types: ['news'], summary: 'Workers AI summary.' } };
      },
    },
  };
  t.mock.method(globalThis, 'fetch', async (input, options) => {
    assert.equal(input, 'https://openrouter.ai/api/v1/chat/completions');
    assert.equal(options.headers.Authorization, 'Bearer fixture-key');
    assert.equal(options.method, 'POST');
    const request = JSON.parse(options.body);
    requests.push(request);
    if (requests.length === 2) return Response.json({}, { status: 429 });
    return Response.json({
      choices: [{ finish_reason: 'stop', message: { content: '{"types":["news"],"summary":"Luna summary."}' } }],
    });
  });

  assert.equal((await getNarrationSummary(article, 'en-US', env)).text, 'Workers AI summary.');
  env.OPENROUTER_API_KEY = 'fixture-key';
  assert.deepEqual(await getNarrationSummary(article, 'en-US', env), { text: 'Luna summary.', source: 'generated' });
  assert.equal((await getNarrationSummary(article, 'en-US', env)).text, 'Luna summary.');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].model, 'openai/gpt-6-luna');
  assert.deepEqual(requests[0].reasoning, { effort: 'low' });
  assert.deepEqual(requests[0].provider, {
    order: ['openai'], allow_fallbacks: false, require_parameters: true,
  });
  assert.equal(requests[0].response_format.type, 'json_schema');
  assert.equal(JSON.parse(requests[0].messages[1].content).body, article.body);

  const revised = { ...article, body: 'Revised article body.' };
  assert.deepEqual(await getNarrationSummary(revised, 'en-US', env), { text: article.summary, source: 'reader' });
  env.SUMMARY_TIMEOUT_MS = 5;
  const abort = t.mock.method(globalThis, 'fetch', (_, { signal }) => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  }));
  assert.deepEqual(await getNarrationSummary(revised, 'en-US', env), { text: article.summary, source: 'reader' });
  assert.equal(abort.mock.calls[0].arguments[1].signal.aborted, true);
  env.SUMMARY_MODEL = '@cf/openai/gpt-oss-120b';
  assert.equal((await getNarrationSummary(article, 'en-US', env)).text, 'Workers AI summary.');
});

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
    site_name: '  The Paper  ',
    published_date: '2026-12-01T23:30:00-05:00',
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
    site_name: ' ',
    source_url: 'https://publisher.example.test/newer',
    published_date: '2026-02-30',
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
  const diagnostic = JSON.stringify({
    event: 'heard-cut', part: 'summary', waitMs: 0, position: 12, speed: 1, readyState: 4,
    hidden: false, source: 'buffer', articleTitle: 'Do not log me',
  });
  const report = (token, origin) => invoke('/api/playback-diagnostics', token, {
    method: 'POST',
    body: diagnostic,
    headers: { Origin: origin, 'Content-Length': String(Buffer.byteLength(diagnostic)) },
  });
  assert.equal((await report(otherToken, 'https://reader.example.test')).status, 403);
  assert.equal((await report(ownerToken, 'https://other.example.test')).status, 400);
  const log = t.mock.method(console, 'info', () => {});
  assert.equal((await report(ownerToken, 'https://reader.example.test')).status, 204);
  assert.equal(log.mock.calls[0].arguments[1].position, 12);
  assert.equal(log.mock.calls[0].arguments[1].articleTitle, undefined);
  log.mock.restore();
  assert.equal(await (await invoke('/')).text(), 'protected page');
  const { articles } = await (await invoke('/api/inbox')).json();
  assert.deepEqual(articles.map(item => item.id), ['older', 'newer']);

  assert.equal((await invoke('/api/episodes/older', otherToken)).status, 403);
  const episodeResponse = await invoke('/api/episodes/older');
  assert.equal(episodeResponse.headers.get('Cache-Control'), 'private, no-store');
  const first = await episodeResponse.json();
  const second = await (await invoke('/api/episodes/newer')).json();
  assert.equal(first.readerUrl, older.url);
  assert.equal(first.publishedDate, '2026-12-01');
  assert.equal(first.siteName, 'The Paper');
  assert.equal(first.summarySource, 'reader');
  assert.deepEqual(first.tracks.map(track => track.part), ['title', 'summary']);
  assert.equal(first.body, 'English body & entities.');
  assert.equal(second.readerUrl, 'https://read.readwise.io/new/read/newer');
  assert.equal(second.publishedDate, null);
  assert.equal(second.siteName, 'publisher.example.test');
  assert.equal(second.summarySource, 'none');
  assert.deepEqual(second.tracks, []);
  assert.equal(second.body, first.body);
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
  assert.equal(first.tracks.at(-1).text, googleInputs[1].input.text);
  assert.equal(googleInputs[1].voice.name, 'en-US-Chirp3-HD-Charon');
  assert.deepEqual(googleInputs[1].audioConfig, { audioEncoding: 'MP3' });

  const state = (id, version, state) => invoke('/api/playback', ownerToken, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id, version, state }),
  });
  assert.equal((await invoke('/api/history', otherToken)).status, 403);
  assert.equal((await state('older', first.version, 'invalid')).status, 400);
  assert.equal((await state('newer', first.version, 'paused')).status, 404);
  assert.equal((await state('older', first.version, 'paused')).status, 204);
  assert.equal(await currentArticle(env), null);
  assert.equal((await state('older', first.version, 'finished')).status, 204);
  assert.deepEqual(await (await invoke('/api/history')).json(), { articles: [] });
  assert.equal((await invoke('/api/history/older')).status, 404);
  assert.equal((await invoke(first.tracks[0].url)).status, 200);
  assert.deepEqual(await currentArticle(env), {
    id: 'older', title: first.title, readerUrl: first.readerUrl, state: 'finished',
  });
  older.location = 'archive';
  const { articles: history } = await (await invoke('/api/history')).json();
  assert.deepEqual(history.map(({ id, title, readerUrl }) => ({ id, title, readerUrl })), [
    { id: 'older', title: first.title, readerUrl: first.readerUrl },
  ]);
  assert.ok(Number.isFinite(Date.parse(history[0].completedAt)));
  const replay = await (await invoke('/api/history/older')).json();
  assert.equal(replay.publishedDate, first.publishedDate);
  assert.equal(replay.siteName, first.siteName);
  assert.equal(replay.body, first.body);
  const beforeReplay = googleInputs.length;
  assert.equal((await invoke(replay.tracks[0].url)).status, 200);
  const source = await (await env.AUDIO.get(`episodes/${first.version}.json`)).json();
  await env.AUDIO.delete(`audio/${source.tracks[0].key}.mp3`);
  assert.equal((await invoke(replay.tracks[0].url)).status, 404);
  assert.equal(googleInputs.length, beforeReplay);
  assert.equal((await invoke('/api/history/older')).status, 404);
  assert.deepEqual(await (await invoke('/api/history')).json(), { articles: [] });
  assert.equal(await articleDetails(env, 'older', 'original'), null);
  older.location = 'new';
  assert.equal((await state(undefined, undefined, 'clear')).status, 204);

  older.published_date = '2026-12-02';
  env.TTS_VOICE_EN = 'en-US-Wavenet-F';
  const changed = await (await invoke('/api/episodes/older')).json();
  assert.equal(changed.publishedDate, '2026-12-02');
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
  assert.equal(generated.body, `${'Long English article. '.repeat(12_000)}The end.`);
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
  assert.deepEqual(generated.tracks.map(track => track.text), ['Old article', 'Generated summary.']);
  assert.deepEqual(googleInputs.slice(beforePrefetch).map(input => input.input.text), generated.tracks.map(track => track.text));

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

test('scheduled retention confirms Reader membership, backfills legacy files and retries deletion', async t => {
  const AUDIO = mockBucket();
  const env = { AUDIO, READWISE_TOKEN: 'test-token', AUDIO_RETENTION_DAYS: '2' };
  const day = 86_400_000;
  const start = Date.UTC(2026, 11, 3);
  const run = days => worker.scheduled({ scheduledTime: start + day * days }, env);
  const clock = id => `audio-retention/${id}`;
  const location = new Map([
    ['keep', 'new'], ['back', 'new'], ['archived', 'new'], ['later', 'later'],
  ]);
  let firstPage = [];
  let pageFailure = false;
  let backDuringRecheck = false;
  let failLookup = false;
  const lookups = [];
  t.mock.method(globalThis, 'fetch', async input => {
    const { searchParams } = new URL(input);
    const id = searchParams.get('id');
    const documents = ids => ids.map(id => ({ id, location: location.get(id) }));
    if (id) {
      lookups.push(id);
      if (id === 'back' && backDuringRecheck) location.set(id, 'new');
      if (id === 'later' && failLookup) return new Response(null, { status: 429 });
      return Response.json({ results: location.has(id) ? documents([id]) : [] });
    }
    assert.equal(searchParams.get('location'), 'new');
    if (!searchParams.has('pageCursor')) {
      return Response.json({ results: documents(firstPage), nextPageCursor: 'rest' });
    }
    if (pageFailure) return new Response(null, { status: 429 });
    return Response.json({
      results: documents([...location].filter(([id, place]) => place === 'new' && !firstPage.includes(id)).map(([id]) => id)),
    });
  });

  async function cache(id, tag = 'original', legacy = false) {
    const settings = voiceSettings('en-US', { TTS_VOICE_EN: 'en-US-Wavenet-D' });
    const track = { part: 'summary', chunk: 0, text: `Article text: ${tag}` };
    track.key = await trackKey(id, track, settings);
    const audio = `audio/${track.key}.mp3`;
    const source = `episodes/${await hash([track.key])}.json`;
    const metadata = legacy ? {} : { customMetadata: { articleId: id } };
    await AUDIO.put(source, JSON.stringify({ tracks: [track], settings }), metadata);
    await AUDIO.put(audio, 'MP3', metadata);
    return { audio, source };
  }

  const kept = await cache('keep');
  const archived = await cache('archived');
  const legacy = await cache('archived', 'old voice', true);
  const later = await cache('later');
  const removed = await cache('removed');
  const back = await cache('back');
  const unlinked = await cache('unknown', 'unknown', true);
  await AUDIO.put('audio/unlinked.mp3', 'MP3');
  const log = t.mock.method(console, 'info', () => {});
  t.mock.method(console, 'warn', () => {});
  firstPage = ['archived'];
  pageFailure = true;
  await assert.rejects(run(0), /rate limiting/);
  assert.equal((await AUDIO.head(legacy.source)).customMetadata, undefined);
  assert.equal(await AUDIO.head(clock('later')), null);
  assert.deepEqual(lookups, []);

  pageFailure = false;
  location.set('archived', 'archive');
  location.set('back', 'later');
  firstPage = [];
  await run(0);
  assert.equal((await AUDIO.head(legacy.source)).customMetadata.articleId, 'archived');
  assert.equal((await AUDIO.head(clock('archived'))).customMetadata.absentSince, String(start));
  assert.equal(await AUDIO.head(clock('keep')), null);
  assert.ok(log.mock.calls.some(call => call.arguments[1]?.manifests === 1 && call.arguments[1]?.audio === 2));
  await run(1);
  assert.ok(await AUDIO.head(archived.audio));
  assert.deepEqual(lookups, []);

  pageFailure = true;
  firstPage = ['back'];
  location.set('back', 'new');
  await assert.rejects(run(2), /rate limiting/);
  assert.ok(await AUDIO.head(clock('back')));
  assert.ok(await AUDIO.head(archived.audio));
  assert.deepEqual(lookups, []);

  pageFailure = false;
  firstPage = [];
  location.set('back', 'later');
  backDuringRecheck = true;
  failLookup = true;
  const remove = AUDIO.delete.bind(AUDIO);
  const partial = t.mock.method(AUDIO, 'delete', async keys => {
    if (Array.isArray(keys) && keys.includes(archived.audio)) {
      await remove(archived.audio);
      throw new Error('Partial R2 failure');
    }
    await remove(keys);
  });
  await assert.rejects(run(2), AggregateError);
  assert.equal(await AUDIO.head(archived.audio), null);
  assert.ok(await AUDIO.head(legacy.audio));
  assert.ok(await AUDIO.head(archived.source));
  assert.ok(await AUDIO.head(clock('archived')));
  assert.equal(await AUDIO.head(removed.audio), null);
  assert.equal(await AUDIO.head(removed.source), null);
  assert.ok(await AUDIO.head(later.audio));
  assert.ok(await AUDIO.head(back.audio));
  assert.equal(await AUDIO.head(clock('back')), null);

  partial.mock.restore();
  backDuringRecheck = false;
  failLookup = false;
  location.set('back', 'archive');
  await run(3);
  for (const file of [archived, legacy, later]) {
    assert.equal(await AUDIO.head(file.source), null);
    assert.equal(await AUDIO.head(file.audio), null);
  }
  assert.equal((await AUDIO.head(clock('back'))).customMetadata.absentSince, String(start + day * 3));
  for (const file of [kept, back, unlinked]) {
    assert.ok(await AUDIO.head(file.source));
    assert.ok(await AUDIO.head(file.audio));
  }
  assert.ok(await AUDIO.head('audio/unlinked.mp3'));

  const article = { id: 'regenerate', title: 'Example', summary: 'Example summary' };
  const prepare = () => prepareEpisode(article, env, playbackPreferences());
  const first = await prepare();
  const manifestKey = `episodes/${first.version}.json`;
  const raw = await (await AUDIO.get(manifestKey)).text();
  await AUDIO.put(manifestKey, raw);
  await prepare();
  assert.equal((await AUDIO.head(manifestKey)).customMetadata.articleId, article.id);
  await run(4);
  await run(6);
  assert.equal(await AUDIO.head(manifestKey), null);
  location.set(article.id, 'new');
  assert.equal((await prepare()).version, first.version);
  assert.ok(await AUDIO.head(manifestKey));
});

test('history and current episode share availability, retained originals, and cleanup', async t => {
  const AUDIO = mockBucket();
  const env = { AUDIO, READWISE_TOKEN: 'reader', AUDIO_RETENTION_DAYS: '1' };
  const documents = new Map();
  t.mock.method(globalThis, 'fetch', async input => {
    const params = new URL(input).searchParams;
    const id = params.get('id');
    const results = id ? [documents.get(id)].filter(Boolean) : [];
    return Response.json({ results });
  });
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-16T00:00:00Z') });

  async function complete(id) {
    const article = {
      id,
      title: `Title ${id}`,
      body: `Original ${id}`,
      summary: `Summary ${id}`,
      readerUrl: `https://read.readwise.io/read/${id}`,
    };
    const prepared = await prepareEpisode(article, env, playbackPreferences());
    const manifestKey = `episodes/${prepared.version}.json`;
    const { tracks, originalKey } = await (await AUDIO.get(manifestKey)).json();
    for (const { key } of tracks) {
      await AUDIO.put(`audio/${key}.mp3`, 'MP3', { customMetadata: { articleId: id } });
    }
    await recordPlayback(env, { id, version: prepared.version, state: 'paused' });
    assert.equal((await currentArticle(env)).state, 'paused');
    await recordPlayback(env, { id, version: prepared.version, state: 'finished' });
    documents.set(id, { id, location: 'archive' });
    return { article, prepared, originalKey };
  }

  const older = await complete('older');
  t.mock.timers.tick(1_000);
  const latest = await complete('latest');
  assert.deepEqual((await listHistory(env)).map(({ id }) => id), ['latest', 'older']);
  assert.deepEqual((await listHistory(env, 1)).map(({ id }) => id), ['latest']);
  assert.equal((await historyManifest(env, 'older')).body, older.article.body);
  assert.equal((await articleDetails(env, 'latest', 'narration')).text, 'Title latest\n\nSummary latest');
  assert.equal((await articleDetails(env, 'latest', 'original')).text, latest.article.body);
  assert.equal(await articleDetails(env, 'unavailable', 'original'), null);

  const refreshed = await prepareEpisode({ ...latest.article, body: 'Revised article', siteName: 'The Paper' },
    env, playbackPreferences());
  assert.equal(refreshed.version, latest.prepared.version);
  assert.equal((await historyManifest(env, 'latest')).siteName, 'The Paper');
  assert.equal((await articleDetails(env, 'latest', 'original')).text, 'Revised article');

  const now = Date.now();
  await worker.scheduled({ scheduledTime: now }, env);
  assert.equal((await listHistory(env)).length, 2);
  await worker.scheduled({ scheduledTime: now + 86_400_000 }, env);
  assert.equal(await currentArticle(env), null);
  assert.deepEqual(await listHistory(env), []);
  await assert.rejects(historyManifest(env, 'latest'), { status: 404 });
  assert.equal(await articleDetails(env, 'latest', 'narration'), null);
  assert.equal(await articleDetails(env, 'latest', 'original'), null);
  assert.equal(await AUDIO.head('playback/history/latest'), null);
  assert.equal(await (await AUDIO.get('playback/current')).json(), null);
  assert.equal(await AUDIO.head(older.originalKey), null);
  assert.equal((await AUDIO.list({ prefix: 'episode-originals/' })).objects.length, 0);
});

test('playback writes retry only R2 throttling and stop after one retry', async t => {
  const AUDIO = mockBucket();
  const env = { AUDIO };
  const { version } = await prepareEpisode({
    id: 'article', title: 'Example', summary: 'Example narration.',
  }, env, playbackPreferences());
  const playback = state => recordPlayback(env, { id: 'article', version, state });
  const throttle = new Error('put: Rate limit exceeded. (10058)');
  const denied = new Error('put: Access denied. (10003)');
  const timers = t.mock.method(globalThis, 'setTimeout', (callback, delay) => {
    assert.ok(delay >= 1_000);
    queueMicrotask(callback);
  });
  const put = AUDIO.put.bind(AUDIO);
  let failures = [];
  const writes = t.mock.method(AUDIO, 'put', async (...args) => {
    const failure = failures.shift();
    if (failure) throw failure;
    return put(...args);
  });

  await playback('playing');
  assert.equal(timers.mock.callCount(), 0);

  failures = [throttle];
  await playback('paused');
  assert.equal(timers.mock.callCount(), 1);
  assert.deepEqual(writes.mock.calls[1].arguments, writes.mock.calls[2].arguments);
  assert.equal((await (await AUDIO.get('playback/current')).json()).state, 'paused');

  failures = [denied];
  await assert.rejects(playback('playing'), denied);
  assert.equal(timers.mock.callCount(), 1);

  failures = [throttle, throttle];
  await assert.rejects(playback('playing'), throttle);
  assert.equal(timers.mock.callCount(), 2);
  assert.equal(writes.mock.callCount(), 6);
});
