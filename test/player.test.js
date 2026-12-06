import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { setImmediate } from 'node:timers/promises';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { chirpVoices, playbackPreferences } from '../src/preferences.js';

class Element extends EventTarget {
  children = [];
  append(...children) { this.children.push(...children); }
  replaceChildren(...children) { this.children = children; }
  setAttribute(name, value) { this[name] = value; }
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
    this.playbackRate = this.defaultPlaybackRate ?? 1;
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

const code = (await readFile(new URL('../player/index.js', import.meta.url), 'utf8')).replace(/^import .*;$/gm, '');

function runPlayer({ document, fetch, storage, performance }) {
  const window = new EventTarget();
  runInNewContext(code, {
    document, window, navigator: {}, URL, URLSearchParams, AbortController, AbortSignal, Blob, fetch,
    chirpVoices, playbackPreferences, performance,
    localStorage: {
      getItem: key => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, value),
      removeItem: key => storage.delete(key),
    },
  });
  return window;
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
  document.baseURI = 'https://player.example.test/?playback-diagnostics=1';
  document.hidden = false;
  document.createElement = tag => tag === 'audio' ? new AudioElement() : new Element();
  document.querySelector = selector => {
    if (!elements.has(selector)) elements.set(selector, new Element());
    return elements.get(selector);
  };
  const element = document.querySelector;
  const getRequests = [];
  const queryStrings = [];
  const moves = [];
  const audioRequests = [];
  const diagnostics = [];
  let elapsedMs = 0;
  const storage = new Map();
  storage.set('reader-by-ear:position', JSON.stringify({
    article: 'first', version: 'legacy', part: 'body', seconds: 12, chunkSeconds: 12, chunk: 0,
  }));
  storage.set('reader-by-ear:playback-preferences', JSON.stringify({ voiceEn: 'Puck' }));
  storage.set('reader-by-ear:playback-speed', '1.25');
  let canArchive = false;
  let pendingTitleBuffer;
  const articles = ['first', 'missing-one', 'missing-two', 'last'].map(id => ({
    id, title: id, readerUrl: `https://read.readwise.io/read/${id}`,
  }));
  const fetch = async (input, options = {}) => {
    if (input === '/api/inbox') return Response.json({ articles });
    if (input === '/api/playback-diagnostics') {
      diagnostics.push(JSON.parse(options.body));
      return new Response(null, { status: 204 });
    }
    if (input.startsWith('/api/audio/')) {
      audioRequests.push(input);
      if (input === '/api/audio/first/title-continued' && !options.headers?.Range) {
        pendingTitleBuffer = options.signal;
        return new Promise((_, reject) => {
          options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
        });
      }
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
    const tracks = id.startsWith('missing') ? [] : [
      { part: 'title', chunk: 0, text: `${id} title`, url: `/api/audio/${id}/title` },
      { part: 'title', chunk: 1, text: 'Continued title', url: `/api/audio/${id}/title-continued` },
      { part: 'summary', chunk: 0, text: `${id} summary`, url: `/api/audio/${id}/summary` },
    ];
    return Response.json({ ...article, body: `${id} body`, tracks, version: id, summarySource: tracks.length ? 'generated' : 'none' });
  };
  runPlayer({ document, fetch, storage, performance: { now: () => elapsedMs } });

  await until(() => audio.src?.endsWith('/first/title'));
  const transcript = element('#transcript-content');
  const sectionTexts = content => content.children.map(section => section.children.map(child => child.textContent));
  assert.equal(element('#transcript').hidden, false);
  assert.deepEqual(sectionTexts(transcript), [
    ['Title', 'first title', 'Continued title'],
    ['Summary', 'first summary'],
    ['Article body (for reading)', 'first body'],
  ]);
  const speed = element('#playback-speed');
  assert.equal(speed.value, '1.25');
  assert.equal(audio.playbackRate, 1.25);
  await audio.play();
  audio.currentTime = 10;
  speed.value = '1.5';
  speed.dispatchEvent(new Event('change'));
  assert.equal(audio.playbackRate, 1.5);
  assert.equal(audio.currentTime, 10);
  assert.equal(audio.paused, false);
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
  await until(() => pendingTitleBuffer);
  document.hidden = true;
  audio.finish();
  await until(() => !audio.paused && audio.currentTime === 0);
  assert.ok(audio.src.endsWith('/first/title-continued'));
  assert.equal(pendingTitleBuffer.aborted, true);
  assert.equal(element('#part').textContent, 'Title');
  assert.equal(audio.playbackRate, 1.5);
  document.hidden = false;
  audio.finish();
  await until(() => element('#part').textContent === 'Summary' && !audio.paused);
  assert.equal(audio.playbackRate, 1.5);
  audio.dispatchEvent(new Event('loadedmetadata'));
  audio.currentTime = 12;
  assert.equal(element('#mark-audio-cut').hidden, false);
  assert.deepEqual(diagnostics, []);
  audio.readyState = 2;
  audio.dispatchEvent(new Event('waiting'));
  audio.dispatchEvent(new Event('waiting'));
  elapsedMs = 300;
  audio.readyState = 4;
  audio.dispatchEvent(new Event('playing'));
  element('#mark-audio-cut').dispatchEvent(new Event('click'));
  assert.deepEqual(diagnostics.map(({ event, waitMs, position, readyState, part }) =>
    [event, waitMs, position, readyState, part]), [
    ['waiting', 0, 12, 2, 'summary'],
    ['resumed', 300, 12, 4, 'summary'],
    ['heard-cut', 0, 12, 4, 'summary'],
  ]);
  const link = element('#open-reader');
  assert.equal(link.href, 'https://read.readwise.io/read/first');
  link.dispatchEvent(new Event('click'));
  assert.equal(audio.paused, true);
  speed.value = '2';
  speed.dispatchEvent(new Event('change'));
  assert.equal(audio.playbackRate, 2);
  assert.equal(audio.paused, true);
  assert.equal(audio.currentTime, 12);
  assert.equal(storage.get('reader-by-ear:playback-speed'), '2');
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
  assert.deepEqual(sectionTexts(transcript), [
    ['Title', 'last title', 'Continued title'],
    ['Summary', 'last summary'],
    ['Article body (for reading)', 'last body'],
  ]);
  const skippedTranscript = element('#skipped-links').children[0].children[1];
  skippedTranscript.dispatchEvent(new Event('toggle'));
  assert.deepEqual(sectionTexts(skippedTranscript.children[1]), [
    ['Title', 'missing-one'],
    ['Article body (for reading)', 'missing-one body'],
  ]);
  assert.equal(audio.paused, false);
  assert.equal(audioRequests.some(url => /body|missing/.test(url)), false);
  assert.equal(link.href, 'https://read.readwise.io/read/last');
  assert.equal(audio.playbackRate, 2);
});

test('the episode timeline and 15-second controls share seeking across chunks and restore the position', async () => {
  const storage = new Map();
  const moves = [];
  const article = { id: 'long', title: 'Long article' };
  const tracks = [
    { part: 'title', chunk: 0, url: '/api/audio/title' },
    { part: 'summary', chunk: 0, url: '/api/audio/summary' },
    { part: 'summary', chunk: 1, url: '/api/audio/summary-continued' },
  ];
  const lengths = [8, 42, 33];
  let needsRetry = true;
  function testAudio() {
    const audio = new AudioElement();
    Object.defineProperty(audio, 'src', {
      get: () => audio.source,
      set(value) {
        audio.source = value;
        audio.currentTime = 0;
        audio.ended = false;
        const index = tracks.findIndex(track => value.endsWith(track.url));
        queueMicrotask(() => {
          if (audio.src !== value) return;
          audio.duration = lengths[index];
          audio.dispatchEvent(new Event('loadedmetadata'));
        });
      },
    });
    return audio;
  }
  const fetch = async (input, options = {}) => {
    if (input === '/api/inbox') return Response.json({ articles: [article] });
    if (options.method === 'PATCH') {
      moves.push(input);
      return Response.json({ location: 'archive' });
    }
    if (input.startsWith('/api/audio/')) {
      if (input === tracks[2].url && needsRetry) {
        needsRetry = false;
        return new Response(null, { status: 503 });
      }
      return new Response(new Uint8Array([1]), { status: 206 });
    }
    return Response.json({ ...article, tracks, version: 'long-v1', summarySource: 'reader' });
  };
  function openPlayer() {
    const audio = testAudio();
    const elements = new Map([['#player', audio]]);
    const document = new EventTarget();
    document.baseURI = 'https://player.example.test/';
    document.createElement = tag => tag === 'audio' ? testAudio() : new Element();
    document.querySelector = id => {
      if (!elements.has(id)) elements.set(id, new Element());
      return elements.get(id);
    };
    const element = document.querySelector;
    const window = runPlayer({ document, fetch, storage });
    return { audio, element, window, click: id => element(id).dispatchEvent(new Event('click')) };
  }

  const { audio, element, window, click } = openPlayer();
  const timeline = element('#episode-timeline');
  const elapsed = element('#episode-elapsed');
  await until(() => element('#retry-timeline').hidden === false);
  assert.equal(timeline.disabled, true);
  click('#retry-timeline');
  await until(() => timeline.disabled === false);
  assert.equal(element('#episode-duration').textContent, '1:23');

  click('#toggle-playback');
  click('#forward-15');
  await until(() => audio.src.endsWith(tracks[1].url) && audio.currentTime === 7);
  assert.equal(audio.paused, false);
  assert.equal(elapsed.textContent, '0:15');
  audio.finish();
  await until(() => audio.src.endsWith(tracks[2].url) && !audio.paused);
  assert.equal(elapsed.textContent, '0:50');
  click('#back-15');
  await until(() => audio.src.endsWith(tracks[1].url) && audio.currentTime === 27);
  assert.equal(audio.paused, false);
  assert.equal(elapsed.textContent, '0:35');

  click('#toggle-playback');
  timeline.value = 2;
  timeline.dispatchEvent(new Event('input'));
  assert.equal(elapsed.textContent, '0:02');
  assert.equal(audio.currentTime, 27);
  timeline.dispatchEvent(new Event('change'));
  await until(() => audio.src.endsWith(tracks[0].url) && audio.currentTime === 2);
  assert.equal(audio.paused, true);
  click('#back-15');
  assert.equal(audio.currentTime, 0);

  timeline.value = 75;
  timeline.dispatchEvent(new Event('change'));
  await until(() => audio.src.endsWith(tracks[2].url) && audio.currentTime === 25);
  assert.equal(audio.paused, true);
  window.dispatchEvent(new Event('pagehide'));
  const restored = openPlayer();
  await until(() => restored.element('#episode-timeline').disabled === false);
  assert.equal(restored.audio.currentTime, 25);
  assert.equal(restored.element('#episode-elapsed').textContent, '1:15');
  assert.equal(restored.audio.paused, true);
  restored.click('#toggle-playback');
  restored.click('#forward-15');
  assert.equal(restored.audio.currentTime, 33);
  assert.equal(restored.audio.paused, true);
  restored.audio.finish();
  assert.deepEqual(moves, []);
});
