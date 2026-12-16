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
  toggleAttribute(name, visible) {
    if (visible) this.setAttribute(name, '');
    else this.removeAttribute(name);
  }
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

function runPlayer({ document, fetch, storage, performance, mediaSession }) {
  const window = new EventTarget();
  runInNewContext(code, {
    document, window, navigator: { mediaSession }, URL, URLSearchParams, AbortController, AbortSignal, Blob, fetch,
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
  storage.set('reader-by-ear:autoplay', 'true');
  storage.set('reader-by-ear:auto-archive', 'true');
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
    if (input === '/api/playback') return new Response(null, { status: 204 });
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
    if (input === '/api/playback') return new Response(null, { status: 204 });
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

function openQueuePlayer({ storage = new Map(), history = [], finishRequest } = {}) {
  const audio = new AudioElement();
  const elements = new Map([['#player', audio]]);
  const document = new EventTarget();
  document.baseURI = 'https://player.example.test/';
  document.createElement = tag => tag === 'audio' ? new AudioElement() : new Element();
  document.querySelector = id => {
    if (!elements.has(id)) elements.set(id, new Element());
    return elements.get(id);
  };
  const articles = [
    { id: 'one', title: 'First article', publishedDate: '2026-12-16', siteName: 'The Times' },
    { id: 'two', title: 'Second article', siteName: 'example.org' },
    { id: 'three', title: 'Third article' },
  ];
  const moves = [];
  const contexts = [];
  const gets = [];
  const expired = new Set();
  const fetch = async (path, options = {}) => {
    if (path === '/api/inbox') return Response.json({ articles });
    if (path === '/api/history') {
      return Response.json({ articles: history.filter(item => !expired.has(item.id)) });
    }
    if (path === '/api/playback') {
      const context = JSON.parse(options.body);
      contexts.push(context);
      if (context.state === 'finished') {
        await finishRequest;
        const item = articles.find(article => article.id === context.id) ?? history.find(article => article.id === context.id);
        history = [item, ...history.filter(article => article.id !== context.id)];
      }
      return new Response(null, { status: 204 });
    }
    const id = path.split('/').at(-1);
    if (options.method === 'PATCH') {
      const { location } = JSON.parse(options.body);
      moves.push([id, location]);
      return Response.json({ location });
    }
    gets.push(path);
    const replay = path.startsWith('/api/history/');
    if (replay && expired.has(id)) return Response.json({ error: 'Missing audio' }, { status: 404 });
    const article = (replay ? history : articles).find(item => item.id === id);
    return Response.json({
      ...article,
      version: `${id}-v1`,
      summarySource: 'reader',
      tracks: [{ part: 'summary', chunk: 0, url: `/api/audio/${id}${replay ? '?cached=1' : ''}` }],
    });
  };
  const mediaActions = new Map();
  const mediaSession = { setActionHandler: (action, handler) => mediaActions.set(action, handler) };
  runPlayer({ document, fetch, storage, mediaSession });
  const element = document.querySelector;
  return { audio, click: id => element(id).dispatchEvent(new Event('click')),
    contexts, element, expired, gets, mediaActions, moves, storage };
}

for (const autoplay of [false, true]) {
  for (const autoArchive of [false, true]) {
    test(`natural completion with autoplay ${autoplay} and auto-archive ${autoArchive}`, async () => {
      const { audio, click, contexts, element, moves, storage } = openQueuePlayer();
      for (const [id, checked] of [['#autoplay', autoplay], ['#auto-archive', autoArchive]]) {
        const input = element(id);
        assert.equal(input.checked, false);
        input.checked = checked;
        input.dispatchEvent(new Event('change'));
        assert.equal(storage.get(`reader-by-ear:${id.slice(1)}`), String(checked));
      }

      await until(() => audio.src?.endsWith('/one'));
      click('#toggle-playback');
      assert.equal(element('#toggle-playback')['aria-label'], 'Pause');
      audio.finish();

      const advances = autoplay || autoArchive;
      if (advances) await until(() => audio.src?.endsWith('/two'));
      await until(() => contexts.some(context => context.state === 'finished')
        && (!advances || contexts.some(context => context.id === 'two')));
      assert.deepEqual(moves, autoArchive ? [['one', 'archive']] : []);
      assert.equal(audio.paused, !autoplay);
      assert.equal(element('#toggle-playback')['aria-label'], autoplay ? 'Pause' : 'Play');
      assert.deepEqual(contexts.map(({ id, state }) => [id, state]).slice(0, 3), [
        ['one', 'paused'], ['one', 'playing'], ['one', 'finished'],
      ]);
      assert.equal(contexts.some(({ id, state }, index) => id === 'one' && state === 'paused' && index > 1), false);
    });
  }
}

test('queue and media navigation preserve playback state and article metadata follows the selection', async () => {
  const { audio, click, element, mediaActions, moves, storage } = openQueuePlayer();
  const queue = () => element('#queue-articles').children.map(row => row.children[0]);
  await until(() => audio.src?.endsWith('/one'));
  assert.deepEqual(queue().map(button => button.textContent), ['First article (Current)', 'Second article', 'Third article']);
  assert.equal(queue()[0]['aria-current'], 'true');
  assert.equal(element('#episode-metadata').textContent, '2026-12-16 · The Times');
  assert.equal(element('#episode-metadata').hidden, false);
  assert.equal(element('#previous-article').disabled, true);

  mediaActions.get('nexttrack')();
  await until(() => audio.src?.endsWith('/two'));
  assert.equal(audio.paused, true);
  assert.equal(element('#episode-metadata').textContent, 'example.org');
  click('#toggle-playback');
  queue()[1].dispatchEvent(new Event('click'));
  await until(() => audio.src?.endsWith('/three') && !audio.paused);
  assert.equal(element('#next-article').disabled, true);
  assert.equal(element('#episode-metadata').hidden, true);
  mediaActions.get('previoustrack')();
  await until(() => audio.src?.endsWith('/two') && !audio.paused);
  assert.deepEqual(moves, []);
  click('#later');
  await until(() => audio.src?.endsWith('/three') && !audio.paused);
  assert.deepEqual(moves, [['two', 'later']]);
  assert.deepEqual(queue().map(button => button.textContent), ['Third article (Current)']);
  click('#toggle-playback');
  click('#previous-article');
  await until(() => audio.src?.endsWith('/one'));
  assert.deepEqual(queue().map(button => button.textContent), ['First article (Current)', 'Third article']);
  assert.equal(audio.paused, true);

  storage.set('reader-by-ear:autoplay', 'true');
  storage.set('reader-by-ear:auto-archive', 'true');
  const reloaded = openQueuePlayer({ storage });
  assert.equal(reloaded.element('#autoplay').checked, true);
  assert.equal(reloaded.element('#auto-archive').checked, true);
});

test('history refreshes expired entries and replays cached audio without moving archived articles', async () => {
  const history = [
    { id: 'archived', title: 'Archived article', completedAt: '2026-12-16T03:00:00Z' },
    { id: 'old', title: 'Old article', completedAt: '2026-12-15T16:00:00Z' },
  ];
  const storage = new Map([
    ['reader-by-ear:autoplay', 'true'],
    ['reader-by-ear:auto-archive', 'true'],
  ]);
  const { audio, contexts, element, expired, gets, moves } = openQueuePlayer({ history, storage });
  const list = () => element('#history-articles').children.map(row => row.children[0]);
  const savedInbox = () => storage.get('reader-by-ear:position');
  const details = element('#listening-history');
  await until(() => audio.src?.endsWith('/one'));
  const originalPosition = savedInbox();

  details.open = true;
  details.dispatchEvent(new Event('toggle'));
  await until(() => list().length === 2);
  assert.deepEqual(list().map(button => button.textContent), ['Archived article', 'Old article']);
  expired.add('old');
  list()[1].dispatchEvent(new Event('click'));
  await until(() => list().length === 1 && audio.src?.endsWith('/one'));
  assert.match(element('#history-status').textContent, /expired/);
  assert.equal(audio.paused, true);
  assert.equal(element('#queue-articles').children[0].children[0].textContent, 'First article (Current)');

  list()[0].dispatchEvent(new Event('click'));
  await until(() => audio.src?.endsWith('/archived?cached=1') && !audio.paused);
  assert.deepEqual(gets.filter(path => path.endsWith('/archived')), ['/api/history/archived']);
  assert.equal(element('#archive').disabled, true);
  assert.equal(element('#later').disabled, true);
  audio.finish();
  await until(() => contexts.some(({ id, state }) => id === 'archived' && state === 'finished'));
  assert.equal(audio.paused, true);
  assert.deepEqual(moves, []);
  assert.equal(savedInbox(), originalPosition);

  expired.add('archived');
  audio.error = { code: 2 };
  audio.dispatchEvent(new Event('error'));
  await until(() => list().length === 0 && audio.src?.endsWith('/one'));
  assert.equal(audio.paused, true);
  assert.equal(savedInbox(), originalPosition);
});

test('an in-flight completion is reported before the next selection', async () => {
  let finish;
  const finishRequest = new Promise(resolve => { finish = resolve; });
  const storage = new Map([['reader-by-ear:autoplay', 'true']]);
  const { audio, click, contexts } = openQueuePlayer({ finishRequest, storage });
  await until(() => audio.src?.endsWith('/one'));
  click('#toggle-playback');
  audio.finish();
  await until(() => audio.src?.endsWith('/two') && !audio.paused);
  assert.deepEqual(contexts.map(({ id, state }) => [id, state]), [
    ['one', 'paused'], ['one', 'playing'], ['one', 'finished'],
  ]);
  finish();
  await until(() => contexts.length === 5);
  assert.deepEqual(contexts.slice(3).map(({ id, state }) => [id, state]), [
    ['two', 'paused'], ['two', 'playing'],
  ]);
});

test('seeking back into a finished article changes its playback context to paused', async () => {
  const { audio, click, contexts, element } = openQueuePlayer();
  await until(() => audio.src?.endsWith('/one'));
  audio.dispatchEvent(new Event('loadedmetadata'));
  click('#toggle-playback');
  audio.finish();
  await until(() => contexts.at(-1)?.state === 'finished');
  assert.equal(element('#episode-elapsed').textContent, '0:30');
  click('#back-15');
  await until(() => contexts.at(-1)?.state === 'paused');
  assert.equal(audio.currentTime, 15);
  assert.equal(audio.paused, true);
  assert.deepEqual(contexts.map(({ state }) => state), ['paused', 'playing', 'finished', 'paused']);
});
