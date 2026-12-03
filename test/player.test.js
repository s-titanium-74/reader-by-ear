import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { setImmediate } from 'node:timers/promises';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { chirpVoices, playbackPreferences } from '../src/preferences.js';

class Element extends EventTarget {
  children = [];
  append(child) { this.children.push(child); }
  removeAttribute(name) { delete this[name]; }
  hasAttribute(name) { return name in this; }
}

class AudioElement extends Element {
  paused = true;
  currentTime = 0;
  duration = 30;
  ended = false;

  get currentSrc() { return this.src; }
  set src(value) {
    this.source = value;
    this.currentTime = 0;
    this.ended = false;
  }
  get src() { return this.source; }
  hasAttribute(name) { return name === 'src' ? Boolean(this.source) : super.hasAttribute(name); }
  removeAttribute(name) {
    if (name === 'src') this.source = '';
    else super.removeAttribute(name);
  }

  load() {}

  async play() {
    this.paused = false;
    this.dispatchEvent(new Event('playing'));
  }

  pause() {
    if (this.paused) return;
    this.paused = true;
    this.dispatchEvent(new Event('pause'));
  }

  finish() {
    this.currentTime = this.duration;
    this.ended = true;
    this.pause();
    this.dispatchEvent(new Event('ended'));
  }
}

async function until(condition) {
  for (let tick = 0; tick < 50; tick += 1) {
    if (condition()) return;
    await setImmediate();
  }
  assert.fail('The player did not reach the expected state.');
}

test('opening Reader pauses, and advancing skips unsummarized articles without moving them', async () => {
  const audio = new AudioElement();
  const elements = new Map([['#player', audio]]);
  const document = new EventTarget();
  document.baseURI = 'https://player.example.test';
  document.createElement = () => new Element();
  document.querySelector = selector => {
    if (!elements.has(selector)) elements.set(selector, new Element());
    return elements.get(selector);
  };
  const element = document.querySelector;
  const getRequests = [];
  const queryStrings = [];
  const moves = [];
  const audioRequests = [];
  const storage = new Map();
  storage.set('reader-by-ear:position', JSON.stringify({
    article: 'first', version: 'legacy', part: 'body', seconds: 12, chunkSeconds: 12, chunk: 0,
  }));
  storage.set('reader-by-ear:playback-preferences', JSON.stringify({ voiceEn: 'Puck' }));
  let canArchive = false;
  const articles = ['first', 'missing-one', 'missing-two', 'last'].map(id => ({
    id, title: id, readerUrl: `https://read.readwise.io/read/${id}`,
  }));
  const fetch = async (input, options = {}) => {
    if (input === '/api/inbox') return Response.json({ articles });
    if (input.startsWith('/api/audio/')) {
      audioRequests.push(input);
      return new Response(new Uint8Array([1, 2, 3]), {
        status: options.headers?.Range ? 206 : 200,
        headers: { 'Content-Type': 'audio/mpeg' },
      });
    }
    const url = new URL(input, document.baseURI);
    const id = url.pathname.split('/').at(-1);
    if (options.method === 'PATCH') {
      moves.push([id, JSON.parse(options.body).location]);
      return canArchive ? Response.json({ location: 'archive' }) : Response.json({ error: 'Archive failed.' }, { status: 502 });
    }
    getRequests.push(id);
    queryStrings.push(url.search);
    const article = articles.find(item => item.id === id);
    const tracks = id.startsWith('missing') ? [] : ['title', 'summary'].map(part => ({
      part, chunk: 0, url: `/api/audio/${id}/${part}`,
    }));
    return Response.json({ ...article, tracks, version: id, summarySource: tracks.length ? 'generated' : 'none' });
  };
  const code = await readFile(new URL('../player/index.js', import.meta.url), 'utf8');
  runInNewContext(code.replace(/^import .*;$/gm, ''), {
    document, window: new EventTarget(), navigator: {}, URL, URLSearchParams, AbortController, AbortSignal, fetch,
    chirpVoices, playbackPreferences,
    localStorage: {
      getItem: key => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, value),
      removeItem: key => storage.delete(key),
    },
  });

  await until(() => audio.src?.endsWith('/first/title'));
  await audio.play();
  await until(() => getRequests.includes('missing-one'));
  assert.deepEqual(getRequests, ['first', 'missing-one']);
  assert.deepEqual(queryStrings, ['?voiceEn=Puck', '?voiceEn=Puck']);
  assert.equal(element('#voice-en').value, 'Puck');
  assert.equal(element('#voice-ja').children.length, 30);
  element('#summary-language').value = 'ja-JP';
  element('#voice-ja').value = 'Kore';
  element('#voice-en').value = 'Orus';
  element('#playback-settings').dispatchEvent(new Event('submit', { cancelable: true }));
  await until(() => getRequests.length === 3);
  assert.equal(element('#episode').textContent, 'first');
  assert.equal(audio.paused, false);
  assert.deepEqual(JSON.parse(storage.get('reader-by-ear:playback-preferences')), {
    summaryLanguage: 'ja-JP', voiceJa: 'Kore', voiceEn: 'Orus',
  });
  audio.finish();
  await until(() => element('#part').textContent === 'Summary' && !audio.paused);
  audio.dispatchEvent(new Event('loadedmetadata'));
  audio.currentTime = 12;
  const link = element('#open-reader');
  assert.equal(link.href, 'https://read.readwise.io/read/first');
  link.dispatchEvent(new Event('click'));
  assert.equal(audio.paused, true);
  assert.equal(JSON.parse(storage.get('reader-by-ear:position')).seconds, 12);
  assert.deepEqual(moves, []);
  // A queued ended event during the handoff must not archive the article.
  audio.dispatchEvent(new Event('ended'));
  assert.deepEqual(moves, []);

  await audio.play();
  document.hidden = true;
  audio.finish();
  await until(() => element('#status').textContent === 'Archive failed.');
  assert.equal(element('#episode').textContent, 'first');
  assert.deepEqual(getRequests, ['first', 'missing-one', 'missing-one']);

  canArchive = true;
  element('#retry').dispatchEvent(new Event('click'));
  await until(() => element('#episode').textContent === 'last' && !audio.paused);
  assert.deepEqual(moves, [['first', 'archive'], ['first', 'archive']]);
  assert.deepEqual(getRequests, ['first', 'missing-one', 'missing-one', 'missing-two', 'last']);
  assert.deepEqual(queryStrings.slice(2), Array(3).fill('?summaryLanguage=ja-JP&voiceJa=Kore&voiceEn=Orus'));
  assert.match(element('#skipped').textContent, /2 articles without summaries left in Inbox/);
  assert.deepEqual(element('#skipped-links').children.map(item => item.children[0].href), [
    'https://read.readwise.io/read/missing-one',
    'https://read.readwise.io/read/missing-two',
  ]);
  assert.equal(audioRequests.some(url => /body|missing/.test(url)), false);
  assert.equal(link.href, 'https://read.readwise.io/read/last');
});
