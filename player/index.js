import './player.css';
import { chirpVoices, playbackPreferences } from '../src/preferences.js';

const partNames = { title: 'Title', summary: 'Summary', body: 'Body' };
const storageKey = 'reader-by-ear:position';
const preferencesKey = 'reader-by-ear:playback-preferences';
const speedKey = 'reader-by-ear:playback-speed';
const speeds = [0.75, 1, 1.25, 1.5, 2];
const audio = document.querySelector('#player');
const speedControl = document.querySelector('#speed-control');
const speedSelect = document.querySelector('#playback-speed');
const title = document.querySelector('#episode');
const metadata = document.querySelector('#episode-metadata');
const partLabel = document.querySelector('#part');
const transport = document.querySelector('#episode-transport');
const playbackControls = document.querySelector('#episode-buttons');
const timeline = document.querySelector('#episode-timeline');
const elapsedLabel = document.querySelector('#episode-elapsed');
const durationLabel = document.querySelector('#episode-duration');
const timelineRetry = document.querySelector('#retry-timeline');
const backButton = document.querySelector('#back-15');
const forwardButton = document.querySelector('#forward-15');
const previousButton = document.querySelector('#previous-article');
const nextButton = document.querySelector('#next-article');
const status = document.querySelector('#status');
const laterButton = document.querySelector('#later');
const archiveButton = document.querySelector('#archive');
const readerLink = document.querySelector('#open-reader');
const transcript = document.querySelector('#transcript');
const transcriptContent = document.querySelector('#transcript-content');
const skipped = document.querySelector('#skipped');
const skippedArticles = document.querySelector('#skipped-articles');
const skippedLinks = document.querySelector('#skipped-links');
const playbackButton = document.querySelector('#toggle-playback');
const playIcon = document.querySelector('#play-icon');
const pauseIcon = document.querySelector('#pause-icon');
const retryButton = document.querySelector('#retry');
const markAudioCut = document.querySelector('#mark-audio-cut');
const diagnosePlayback = new URL(document.baseURI).searchParams.get('playback-diagnostics') === '1';
const settingsForm = document.querySelector('#playback-settings');
const summaryLanguage = document.querySelector('#summary-language');
const voiceJa = document.querySelector('#voice-ja');
const voiceEn = document.querySelector('#voice-en');
const settingsStatus = document.querySelector('#settings-status');
const autoplay = document.querySelector('#autoplay');
const autoArchive = document.querySelector('#auto-archive');
const queueList = document.querySelector('#queue-articles');
const queueStatus = document.querySelector('#queue-status');
const historyDetails = document.querySelector('#listening-history');
const historyList = document.querySelector('#history-articles');
const historyStatus = document.querySelector('#history-status');
const mediaSession = navigator.mediaSession;

let inbox = [];
let episodeIndex = -1;
let episode;
let replay;
let trackIndex = -1;
let offsetToSeek = null;
let partStart = 0;
let selection = 0;
let retry;
let wantsPlayback = false;
let resumeWhenVisible = false;
let moving = false;
let skippedCount = 0;
let lastSavedSecond = -1;
let sourceUrl;
let sourceSelection;
let bufferedTrack;
let playingSource;
let waitingSince = null;
let durations = [];
let durationLoad;
let scrubbing = false;
let parkedAtEnd = false;
let finished = false;
let playbackUpdates = Promise.resolve();
let reportedPlayback;
let historyLoad = 0;
const manifests = new Map();
const warmingEpisodes = new Set();
const warmedTracks = new Map();
let preferences = readPreferences();
let speed = readSpeed();

function readSpeed() {
  try {
    const stored = Number(localStorage.getItem(speedKey));
    if (speeds.includes(stored)) return stored;
  } catch {
    // Playback settings are usable even when browser storage is blocked.
  }
  return 1;
}

function initToggle(input, name) {
  const key = `reader-by-ear:${name}`;
  try {
    input.checked = localStorage.getItem(key) === 'true';
  } catch {
    input.checked = false;
  }
  input.addEventListener('change', () => {
    try {
      localStorage.setItem(key, String(input.checked));
    } catch {
      // The preference still applies for this session.
    }
  });
}

function changeSpeed() {
  const selected = Number(speedSelect.value);
  if (!speeds.includes(selected)) return;
  speed = selected;
  audio.defaultPlaybackRate = speed;
  audio.playbackRate = speed;
  try {
    localStorage.setItem(speedKey, String(speed));
  } catch {
    // Keep the rate for the rest of this session.
  }
}

function readPreferences() {
  try {
    return playbackPreferences(JSON.parse(localStorage.getItem(preferencesKey)));
  } catch {
    return playbackPreferences();
  }
}

function initSettings() {
  for (const select of [voiceJa, voiceEn]) {
    for (const voice of chirpVoices) {
      const option = document.createElement('option');
      option.value = voice;
      option.textContent = voice;
      select.append(option);
    }
  }
  summaryLanguage.value = preferences.summaryLanguage;
  voiceJa.value = preferences.voiceJa;
  voiceEn.value = preferences.voiceEn;
}

function saveSettings(event) {
  event.preventDefault();
  const updated = playbackPreferences({
    summaryLanguage: summaryLanguage.value,
    voiceJa: voiceJa.value,
    voiceEn: voiceEn.value,
  });
  let saved = true;
  try {
    localStorage.setItem(preferencesKey, JSON.stringify(updated));
  } catch {
    saved = false;
  }
  if (Object.keys(updated).some(key => updated[key] !== preferences[key])) {
    preferences = updated;
    manifests.clear();
    warmingEpisodes.clear();
    discardBufferedTrack();
    if (!audio.paused) prefetchSuccessors();
  }
  settingsStatus.hidden = false;
  settingsStatus.textContent = saved ? 'Saved for the next article.' : 'Applies to the next article in this session.';
}

async function requestJson(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    headers: { Accept: 'application/json', ...options.headers },
  }).catch(() => {
    throw new Error('The player could not connect. Retry.');
  });
  const data = await response.json().catch(() => null);
  if (!response.ok || !data) {
    if (response.status === 401 || response.status === 403 || response.redirected) {
      throw new Error('Sign in again, then retry.');
    }
    const error = new Error(data?.error || 'The player could not connect. Retry.');
    error.status = response.status;
    throw error;
  }
  return data;
}

function getEpisode(id) {
  if (!manifests.has(id)) {
    const params = new URLSearchParams();
    if (preferences.summaryLanguage !== 'auto') params.set('summaryLanguage', preferences.summaryLanguage);
    if (preferences.voiceJa) params.set('voiceJa', preferences.voiceJa);
    if (preferences.voiceEn) params.set('voiceEn', preferences.voiceEn);
    const search = params.size ? `?${params}` : '';
    const pending = requestJson(`/api/episodes/${encodeURIComponent(id)}${search}`).catch(error => {
      if (manifests.get(id) === pending) manifests.delete(id);
      throw error;
    });
    manifests.set(id, pending);
  }
  return manifests.get(id);
}

function readPosition() {
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey));
    if (!saved || !Number.isFinite(saved.seconds) || saved.seconds < 0
      || !Number.isFinite(saved.chunkSeconds) || saved.chunkSeconds < 0
      || saved.chunkSeconds > saved.seconds || !Number.isInteger(saved.chunk) || saved.chunk < 0) {
      return null;
    }
    return saved;
  } catch {
    return null;
  }
}

function currentOffset() {
  return offsetToSeek ?? audio.currentTime;
}

function clearPosition() {
  try {
    localStorage.removeItem(storageKey);
  } catch {
    // Playback is still available with browser storage disabled.
  }
}

function savePosition() {
  if (replay) return;
  const track = episode?.tracks[trackIndex];
  if (!track) return;
  const chunkSeconds = currentOffset();
  lastSavedSecond = Math.floor(chunkSeconds);
  try {
    localStorage.setItem(storageKey, JSON.stringify({
      article: episode.id,
      version: episode.version,
      part: track.part,
      seconds: partStart + chunkSeconds,
      chunk: track.chunk,
      chunkSeconds,
    }));
  } catch {
    // Playback is still available with browser storage disabled.
  }
}

function formatTime(time) {
  if (!Number.isFinite(time)) return '—';
  const seconds = Math.floor(time);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

function timeBefore(index) {
  return durations.slice(0, index).reduce((total, duration) => total + duration, 0);
}

function showPosition() {
  const total = timeBefore(durations.length);
  const elapsed = timeBefore(trackIndex) + currentOffset();
  const canSeek = trackIndex >= 0 && !moving && total > 0;
  timeline.disabled = backButton.disabled = forwardButton.disabled = !canSeek;
  timeline.max = canSeek ? total : 0;
  if (!scrubbing || !canSeek) timeline.value = canSeek ? Math.min(elapsed, total) : 0;
  elapsedLabel.textContent = formatTime(scrubbing && canSeek ? Number(timeline.value) : elapsed);
  durationLabel.textContent = total > 0 ? formatTime(total) : '—';
  timeline.setAttribute('aria-valuetext', `${elapsedLabel.textContent} of ${durationLabel.textContent}`);
}

function seekEpisode(time) {
  const total = timeBefore(durations.length);
  if (moving || trackIndex < 0 || !(total > 0) || !Number.isFinite(time)) return;
  const target = Math.max(0, Math.min(time, total));
  let index = 0;
  let start = 0;
  while (index < durations.length - 1 && target >= start + durations[index]) {
    start += durations[index];
    index += 1;
  }

  parkedAtEnd = target === total;
  if (parkedAtEnd) pauseCurrent();
  else if (finished) {
    finished = false;
    void updatePlaybackContext('paused');
  }
  const offset = parkedAtEnd ? durations[index] : target - start;
  if (index !== trackIndex) {
    const part = episode.tracks[index].part;
    let first = index;
    while (first > 0 && episode.tracks[first - 1].part === part) first -= 1;
    void selectTrack(index, start - timeBefore(first), offset, { waitForBuffer: false });
    return;
  }
  if (offsetToSeek !== null) offsetToSeek = offset;
  else audio.currentTime = offset;
  showPosition();
  savePosition();
}

function skipBy(seconds) {
  seekEpisode(timeBefore(trackIndex) + currentOffset() + seconds);
}

function updatePlaybackButton() {
  playbackButton.setAttribute('aria-label', wantsPlayback ? 'Pause' : 'Play');
  playIcon.toggleAttribute('hidden', wantsPlayback);
  pauseIcon.toggleAttribute('hidden', !wantsPlayback);
}

function updatePlaybackContext(state) {
  if (state !== 'clear' && !episode) return playbackUpdates;
  const data = state === 'clear' ? { state } : { id: episode.id, version: episode.version, state };
  const body = JSON.stringify(data);
  if (reportedPlayback === body) return playbackUpdates;
  reportedPlayback = body;
  playbackUpdates = playbackUpdates.then(async () => {
    const response = await fetch('/api/playback', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
      keepalive: true,
      signal: AbortSignal.timeout(10_000),
    });
    if (response.status !== 204) throw new Error('Playback context could not be saved.');
  }).catch(() => {
    if (reportedPlayback === body) reportedPlayback = undefined;
  });
  return playbackUpdates;
}

function showArticle(item) {
  title.textContent = item?.title ?? 'Reader Inbox';
  metadata.textContent = [item?.publishedDate, item?.siteName].filter(Boolean).join(' · ');
  metadata.hidden = !metadata.textContent;
}

function articleButton(list, item, select, current = false) {
  const row = document.createElement('li');
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = current ? `${item.title} (Current)` : item.title;
  button.disabled = moving;
  if (current) button.setAttribute('aria-current', 'true');
  button.addEventListener('click', select);
  row.append(button);
  list.append(row);
}

function queueStart() {
  return Math.max(0, episodeIndex);
}

function renderQueue() {
  queueList.replaceChildren();
  if (replay) articleButton(queueList, replay, () => {}, true);
  for (const [index, item] of inbox.entries()) {
    if (index < queueStart()) continue;
    const current = !replay && index === episodeIndex;
    articleButton(queueList, item, () => jumpToEpisode(index), current);
  }
  queueStatus.hidden = Boolean(replay) || queueStart() < inbox.length;
}

async function loadHistory(message = '') {
  const requested = ++historyLoad;
  historyStatus.textContent = message || 'Loading listening history…';
  try {
    const { articles } = await requestJson('/api/history');
    if (requested !== historyLoad) return;
    historyList.replaceChildren();
    for (const item of articles) {
      articleButton(historyList, item, () => void replayEpisode(item));
    }
    historyStatus.textContent = message || (articles.length ? '' : 'No finished articles with cached audio.');
  } catch (error) {
    if (requested === historyLoad) historyStatus.textContent = message || error.message;
  }
}

function showStatus(message, action) {
  status.textContent = message;
  retry = action;
  retryButton.hidden = !action;
}

function setMediaAction(action, handler) {
  try {
    mediaSession?.setActionHandler(action, handler);
  } catch {
    // Register other actions even if this browser does not support this one.
  }
}

function updateActions(item = episode) {
  const track = episode?.tracks[trackIndex];
  const canMove = Boolean(item) && !moving && !replay;
  const canGoPrevious = !moving && episodeIndex > 0;
  const canGoNext = !moving && (replay ? queueStart() : episodeIndex + 1) < inbox.length;
  previousButton.disabled = !canGoPrevious;
  nextButton.disabled = !canGoNext;
  playbackControls.hidden = !track && !canGoPrevious && !canGoNext;
  laterButton.disabled = !canMove;
  archiveButton.disabled = !canMove;
  playbackButton.disabled = moving || !track;
  markAudioCut.disabled = moving || !track;
  const readerUrl = moving ? undefined : episode?.readerUrl;
  readerLink.hidden = !readerUrl;
  if (readerUrl) readerLink.href = readerUrl;
  else readerLink.removeAttribute('href');
  showPosition();
  setMediaAction('previoustrack', canGoPrevious ? previousEpisode : null);
  setMediaAction('nexttrack', canGoNext ? nextEpisode : null);
}

function playCurrent() {
  if (moving || trackIndex < 0) return;
  wantsPlayback = true;
  updatePlaybackButton();
  if (parkedAtEnd) {
    finished = false;
    parkedAtEnd = false;
    void selectTrack(0);
    return;
  }
  resumeWhenVisible = false;
  if (!audio.hasAttribute('src')) return;
  const playingSelection = selection;
  const startedHidden = document.hidden;
  audio.play().catch(error => {
    if (selection !== playingSelection || moving || retry || error.name === 'AbortError' || audio.error) return;
    if (!wantsPlayback || !audio.paused) return;
    if (error.name === 'NotAllowedError') {
      if (document.hidden) {
        resumeWhenVisible = true;
        return;
      }
      if (startedHidden) {
        playCurrent();
        return;
      }
    }
    wantsPlayback = false;
    updatePlaybackButton();
    if (!finished) void updatePlaybackContext('paused');
    showStatus('Playback could not start. Press Play to continue.');
  });
}

function pauseCurrent() {
  wantsPlayback = false;
  resumeWhenVisible = false;
  audio.pause();
  savePosition();
  updatePlaybackButton();
  if (!finished && trackIndex >= 0) void updatePlaybackContext('paused');
}

function renderTranscript(container, { title, tracks, body }) {
  const sections = [];
  for (const { part, text } of tracks) {
    if (!text) continue;
    const last = sections.at(-1);
    if (last?.part === part) last.texts.push(text);
    else sections.push({ part, heading: partNames[part], texts: [text] });
  }
  if (!sections.some(({ part }) => part === 'title')) {
    sections.unshift({ heading: 'Title', texts: [title] });
  }
  if (body) sections.push({ heading: 'Article body (for reading)', texts: [body] });

  container.replaceChildren();
  for (const { heading, texts } of sections) {
    const section = document.createElement('section');
    const label = document.createElement('h3');
    label.textContent = heading;
    section.append(label);
    for (const text of texts) {
      const paragraph = document.createElement('p');
      paragraph.textContent = text;
      section.append(paragraph);
    }
    container.append(section);
  }
  container.scrollTop = 0;
}

function showSkippedArticle(article) {
  const { title, readerUrl } = article;
  skippedCount += 1;
  skipped.hidden = false;
  skipped.textContent = skippedCount === 1
    ? 'One article without a summary left in Inbox.'
    : `${skippedCount} articles without summaries left in Inbox.`;
  const item = document.createElement('li');
  const link = document.createElement('a');
  link.href = readerUrl;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  link.textContent = title;
  link.addEventListener('click', pauseCurrent);
  item.append(link);
  const details = document.createElement('details');
  details.className = 'transcript';
  const summary = document.createElement('summary');
  summary.textContent = 'Transcript';
  const content = document.createElement('div');
  content.className = 'transcript-content';
  content.tabIndex = 0;
  content.setAttribute('role', 'region');
  content.setAttribute('aria-label', title);
  details.append(summary, content);
  details.addEventListener('toggle', () => renderTranscript(content, article), { once: true });
  item.append(details);
  skippedLinks.append(item);
  skippedArticles.hidden = false;
}

function setAudioSource(url) {
  const previous = sourceUrl;
  sourceUrl = url;
  sourceSelection = selection;
  playingSource = undefined;
  waitingSince = null;
  if (url) {
    audio.defaultPlaybackRate = speed;
    audio.src = url;
    audio.playbackRate = speed;
  } else if (previous) {
    audio.removeAttribute('src');
    audio.load();
  }
  if (previous?.startsWith('blob:')) URL.revokeObjectURL(previous);
}

function stopTrack() {
  trackIndex = -1;
  offsetToSeek = null;
  durations = [];
  durationLoad?.abort();
  durationLoad = undefined;
  scrubbing = false;
  parkedAtEnd = false;
  audio.pause();
  setAudioSource();
  transport.hidden = true;
  timelineRetry.hidden = true;
  speedControl.hidden = true;
  partLabel.hidden = true;
  if (mediaSession) mediaSession.playbackState = 'none';
}

function warmTrack(track) {
  if (bufferedTrack?.url === track.url) return bufferedTrack.done;
  if (!warmedTracks.has(track.url)) {
    const done = fetch(track.url, {
      headers: { Range: 'bytes=0-0' },
      signal: AbortSignal.timeout(45_000),
    }).then(async response => {
      if (!response.ok || response.redirected || response.status !== 206) {
        await response.body?.cancel();
        throw new Error('Audio is unavailable.');
      }
      await response.arrayBuffer();
      return true;
    }).catch(() => {
      warmedTracks.delete(track.url);
    });
    warmedTracks.set(track.url, done);
  }
  return warmedTracks.get(track.url);
}

function readDuration(track, warmed, signal) {
  const probe = document.createElement('audio');
  probe.preload = 'metadata';
  const blobUrl = warmed instanceof Blob ? URL.createObjectURL(warmed) : undefined;
  return new Promise(resolve => {
    function finish(duration) {
      probe.removeEventListener('loadedmetadata', onMetadata);
      probe.removeEventListener('error', onError);
      signal.removeEventListener('abort', onError);
      probe.removeAttribute('src');
      probe.load();
      if (blobUrl) URL.revokeObjectURL(blobUrl);
      resolve(duration);
    }
    const onMetadata = () => finish(probe.duration);
    const onError = () => finish(NaN);
    probe.addEventListener('loadedmetadata', onMetadata);
    probe.addEventListener('error', onError);
    signal.addEventListener('abort', onError);
    probe.src = blobUrl ?? new URL(track.url, document.baseURI).href;
    probe.load();
  });
}

async function loadTimeline() {
  if (durationLoad || document.hidden || !episode || !durations.some(Number.isNaN)) return;
  const controller = new AbortController();
  durationLoad = controller;
  timelineRetry.hidden = true;
  const tracks = episode.tracks;
  let failed = false;
  for (const [index, track] of tracks.entries()) {
    if (index === trackIndex || Number.isFinite(durations[index])) continue;
    const warmed = await warmTrack(track);
    if (controller.signal.aborted) return;
    if (index === trackIndex || Number.isFinite(durations[index])) continue;
    const duration = warmed ? await readDuration(track, warmed, AbortSignal.any([
      controller.signal, AbortSignal.timeout(15_000),
    ])) : NaN;
    if (controller.signal.aborted) return;
    if (Number.isFinite(duration) && duration > 0) {
      if (!Number.isFinite(durations[index])) durations[index] = duration;
      showPosition();
    } else if (!Number.isFinite(durations[index])) {
      failed = true;
    }
  }
  durationLoad = undefined;
  timelineRetry.hidden = !failed || !durations.some(Number.isNaN);
}

function discardBufferedTrack() {
  bufferedTrack?.controller.abort();
  bufferedTrack = undefined;
}

function bufferTrack(track) {
  if (bufferedTrack?.url === track.url) return;
  discardBufferedTrack();
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(45_000)]);
  const warm = warmedTracks.get(track.url);
  const buffer = { url: track.url, controller, blob: null };
  buffer.done = (async () => {
    // Reuse any synthesis already started by the next-article prefetch.
    await warm;
    const response = await fetch(track.url, { signal });
    if (response.status !== 200 || response.redirected || !response.headers.get('Content-Type')?.startsWith('audio/')) {
      await response.body?.cancel();
      return null;
    }
    const blob = await response.blob();
    if (blob.size > 0) buffer.blob = blob;
    return buffer.blob;
  })().catch(() => null);
  bufferedTrack = buffer;
}

async function selectTrack(index, start = 0, offset = 0, { waitForBuffer = true } = {}) {
  const track = episode.tracks[index];
  const selected = ++selection;
  resumeWhenVisible = false;
  trackIndex = index;
  partStart = start;
  offsetToSeek = offset;
  transport.hidden = false;
  speedControl.hidden = false;
  partLabel.hidden = false;
  partLabel.textContent = partNames[track.part];
  showStatus('Preparing audio…');
  savePosition();
  updateActions();
  updatePlaybackButton();

  if (mediaSession && typeof MediaMetadata === 'function') {
    mediaSession.metadata = new MediaMetadata({ title: episode.title, artist: partNames[track.part] });
  }
  const buffered = bufferedTrack?.url === track.url ? bufferedTrack : undefined;
  if (!buffered) discardBufferedTrack();
  const warm = buffered?.done ?? warmedTracks.get(track.url);
  let blob = buffered?.blob;
  // Manual seeks should start streaming promptly. A hidden page can also suspend fetch callbacks.
  if (!blob && warm && waitForBuffer && !document.hidden) {
    setAudioSource();
    await warm;
    blob = buffered?.blob;
  }
  if (selected !== selection) return;
  if (buffered && bufferedTrack === buffered) {
    if (!blob) buffered.controller.abort();
    bufferedTrack = undefined;
  }
  setAudioSource(blob ? URL.createObjectURL(blob) : new URL(track.url, document.baseURI).href);
  void loadTimeline();
  if (wantsPlayback) playCurrent();
}

function beginEpisode(play) {
  const selected = ++selection;
  stopTrack();
  wantsPlayback = play;
  finished = false;
  episode = undefined;
  transcript.hidden = true;
  transcriptContent.replaceChildren();
  return selected;
}

async function startEpisode(manifest, saved) {
  episode = manifest;
  durations = manifest.tracks.map(() => NaN);
  showArticle(manifest);
  transcript.hidden = false;
  renderTranscript(transcriptContent, manifest);
  void updatePlaybackContext('paused');
  const sameVersion = saved?.version === manifest.version;
  const restoredTrack = manifest.tracks.findIndex(track =>
    track.part === saved?.part && track.chunk === (sameVersion ? saved.chunk : 0));
  if (sameVersion && restoredTrack >= 0) {
    await selectTrack(restoredTrack, saved.seconds - saved.chunkSeconds, saved.chunkSeconds);
  } else {
    await selectTrack(Math.max(0, restoredTrack));
  }
}

async function selectEpisode(index, play = false, saved, direction = 1) {
  const selected = beginEpisode(play);
  replay = undefined;

  let manifest;
  while (index < inbox.length) {
    const item = inbox[index];
    episodeIndex = index;
    showArticle(item);
    updateActions();
    renderQueue();
    showStatus('Preparing summary…');
    try {
      manifest = await getEpisode(item.id);
    } catch (error) {
      if (selected === selection) {
        updateActions(item);
        void updatePlaybackContext('clear');
        showStatus(error.message, () => selectEpisode(index, play, saved, direction));
      }
      return;
    }
    if (selected !== selection) return;
    if (manifest.summarySource !== 'none' && manifest.tracks.length) break;

    manifests.delete(item.id);
    inbox.splice(index, 1);
    clearPosition();
    saved = undefined;
    showSkippedArticle(manifest);
    if (direction < 0 && index > 0) index -= 1;
  }

  if (index === inbox.length) {
    episodeIndex = index;
    discardBufferedTrack();
    wantsPlayback = false;
    updatePlaybackButton();
    showArticle();
    updateActions();
    renderQueue();
    void updatePlaybackContext('clear');
    showStatus('You reached the end of this playback queue.');
    return;
  }

  await startEpisode(manifest, saved);
}

function jumpToEpisode(index, direction) {
  if (moving || !inbox[index] || (!replay && index === episodeIndex)) return;
  void selectEpisode(index, wantsPlayback || !audio.paused, undefined, direction);
}

function previousEpisode() {
  jumpToEpisode(episodeIndex - 1, -1);
}

function nextEpisode() {
  jumpToEpisode(replay ? queueStart() : episodeIndex + 1);
}

async function expireReplay() {
  void loadHistory('The cached audio for this article has expired.');
  const index = queueStart();
  const saved = readPosition();
  await selectEpisode(index, false, inbox[index]?.id === saved?.article ? saved : undefined);
}

async function replayEpisode(item) {
  if (moving) return;
  const selected = beginEpisode(true);
  discardBufferedTrack();
  replay = item;
  showArticle(item);
  updateActions();
  renderQueue();
  showStatus('Loading cached audio…');
  try {
    const manifest = await requestJson(`/api/history/${encodeURIComponent(item.id)}`);
    if (selected === selection) await startEpisode(manifest);
  } catch (error) {
    if (selected !== selection) return;
    wantsPlayback = false;
    if (error.status === 404) {
      await expireReplay();
    } else {
      void updatePlaybackContext('clear');
      showStatus(error.message, () => void replayEpisode(item));
    }
  }
}

async function moveCurrent(location, play = wantsPlayback || !audio.paused) {
  const item = inbox[episodeIndex];
  if (replay || moving || archiveButton.disabled || !item) return;
  moving = true;
  pauseCurrent();
  updateActions();
  renderQueue();
  showStatus(location === 'later' ? 'Moving to Later…' : 'Archiving…');
  try {
    const moved = await requestJson(`/api/episodes/${encodeURIComponent(item.id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ location }),
    });
    if (moved.location !== location) throw new Error('The player could not confirm the move. Retry.');
  } catch (error) {
    moving = false;
    updateActions(item);
    renderQueue();
    showStatus(error.message, () => moveCurrent(location, play));
    return;
  }

  moving = false;
  manifests.delete(item.id);
  for (const track of episode?.tracks ?? []) warmedTracks.delete(track.url);
  inbox.splice(episodeIndex, 1);
  clearPosition();
  await selectEpisode(episodeIndex, play);
}

function archiveCurrent() {
  void moveCurrent('archive');
}

async function warmEpisode(item) {
  const selectedPreferences = preferences;
  warmingEpisodes.add(item.id);
  try {
    const manifest = await getEpisode(item.id);
    for (const track of manifest.tracks) {
      if (replay || preferences !== selectedPreferences || inbox.indexOf(item) <= episodeIndex) break;
      await warmTrack(track);
    }
  } catch {
    // Playback can retry a manifest that failed to prefetch.
  } finally {
    if (preferences === selectedPreferences) warmingEpisodes.delete(item.id);
  }
}

function prefetchSuccessors() {
  const tracks = episode?.tracks;
  if (!tracks || trackIndex < 0) return;
  const nextTrack = tracks[trackIndex + 1];
  if (nextTrack) bufferTrack(nextTrack);
  const nextItem = replay ? undefined : inbox[episodeIndex + 1];
  if (!nextTrack && nextItem) {
    const selected = selection;
    const selectedPreferences = preferences;
    void getEpisode(nextItem.id).then(manifest => {
      if (selected === selection && preferences === selectedPreferences && manifest.tracks[0]) {
        bufferTrack(manifest.tracks[0]);
      }
    }).catch(() => {});
  }
  if (nextItem && !warmingEpisodes.has(nextItem.id)) void warmEpisode(nextItem);
}

function isCurrentTrack() {
  return trackIndex >= 0 && sourceSelection === selection && sourceUrl && audio.currentSrc === sourceUrl;
}

function reportPlayback(event, waitMs = 0) {
  if (!diagnosePlayback || !isCurrentTrack()) return;
  const { part } = episode.tracks[trackIndex];
  void fetch('/api/playback-diagnostics', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    keepalive: true,
    body: JSON.stringify({
      event, part, waitMs,
      position: Math.round(audio.currentTime * 10) / 10,
      speed,
      readyState: audio.readyState,
      hidden: document.hidden,
      source: sourceUrl.startsWith('blob:') ? 'buffer' : 'stream',
    }),
  }).catch(() => {});
}

function recordCurrentDuration() {
  if (Number.isFinite(audio.duration) && audio.duration > 0) durations[trackIndex] = audio.duration;
  showPosition();
  if (!durations.some(Number.isNaN)) timelineRetry.hidden = true;
}

audio.addEventListener('durationchange', () => {
  if (isCurrentTrack()) recordCurrentDuration();
});
audio.addEventListener('loadedmetadata', () => {
  if (!isCurrentTrack()) return;
  if (offsetToSeek !== null) {
    if (offsetToSeek > 0 && Number.isFinite(audio.duration)) {
      const finalTrack = trackIndex === durations.length - 1;
      parkedAtEnd = finalTrack && (parkedAtEnd || (!wantsPlayback && offsetToSeek >= audio.duration));
      const offset = parkedAtEnd ? audio.duration : Math.min(offsetToSeek, Math.max(0, audio.duration - 0.001));
      audio.currentTime = offset;
    }
    offsetToSeek = null;
    savePosition();
  }
  recordCurrentDuration();
  if (!moving && !retry) showStatus('');
});

audio.addEventListener('timeupdate', () => {
  if (!isCurrentTrack()) return;
  showPosition();
  if (Math.floor(currentOffset()) !== lastSavedSecond) savePosition();
});
audio.addEventListener('seeked', () => {
  if (isCurrentTrack()) savePosition();
});
audio.addEventListener('playing', () => {
  if (!isCurrentTrack() || audio.paused) return;
  if (moving) {
    audio.pause();
    return;
  }
  wantsPlayback = true;
  finished = false;
  updatePlaybackButton();
  void updatePlaybackContext('playing');
  if (diagnosePlayback) {
    if (playingSource === sourceUrl && waitingSince !== null) {
      reportPlayback('resumed', Math.min(300_000, Math.round(performance.now() - waitingSince)));
    }
    waitingSince = null;
    playingSource = sourceUrl;
  }
  resumeWhenVisible = false;
  if (!retry) showStatus('');
  if (mediaSession) mediaSession.playbackState = 'playing';
  prefetchSuccessors();
});
audio.addEventListener('waiting', () => {
  if (!diagnosePlayback || waitingSince !== null || playingSource !== sourceUrl
    || !isCurrentTrack() || audio.seeking || audio.paused) return;
  waitingSince = performance.now();
  reportPlayback('waiting');
});
audio.addEventListener('seeking', () => {
  waitingSince = null;
});
audio.addEventListener('pause', () => {
  if (!isCurrentTrack() || !audio.paused) return;
  waitingSince = null;
  if (!audio.ended && offsetToSeek === null && !resumeWhenVisible) {
    wantsPlayback = false;
    savePosition();
    if (!finished) void updatePlaybackContext('paused');
  }
  updatePlaybackButton();
  if (mediaSession) mediaSession.playbackState = 'paused';
});
audio.addEventListener('error', () => {
  if (moving || trackIndex < 0 || !audio.error) return;
  const offset = currentOffset();
  if (sourceUrl?.startsWith('blob:')) {
    void selectTrack(trackIndex, partStart, offset);
    return;
  }
  if (replay) {
    const item = replay;
    const selected = selection;
    pauseCurrent();
    showStatus('Cached audio could not load. Retry to check availability.', () => void replayEpisode(item));
    void requestJson(`/api/history/${encodeURIComponent(item.id)}`).catch(error => {
      if (selected === selection && error.status === 404) void expireReplay();
    });
    return;
  }
  showStatus('Audio could not load. Retry, or refresh to sign in again.', () => {
    void selectTrack(trackIndex, partStart, offset);
  });
});
audio.addEventListener('ended', () => {
  if (moving || parkedAtEnd || !wantsPlayback || !isCurrentTrack() || !audio.ended) return;
  const current = episode.tracks[trackIndex];
  const next = episode.tracks[trackIndex + 1];
  if (next) {
    const start = next.part === current.part ? partStart + audio.currentTime : 0;
    void selectTrack(trackIndex + 1, start);
  } else {
    finished = true;
    parkedAtEnd = true;
    pauseCurrent();
    showPosition();
    void updatePlaybackContext('finished').then(() => {
      if (historyDetails.open) void loadHistory();
    });
    if (!replay && autoArchive.checked) void moveCurrent('archive', autoplay.checked);
    else if (!replay && autoplay.checked && inbox[episodeIndex + 1]) {
      void selectEpisode(episodeIndex + 1, true);
    }
  }
});

document.addEventListener('visibilitychange', () => {
  if (document.hidden) savePosition();
  else {
    if (resumeWhenVisible && wantsPlayback) playCurrent();
    void loadTimeline();
  }
});
window.addEventListener('pagehide', savePosition);
laterButton.addEventListener('click', () => void moveCurrent('later'));
archiveButton.addEventListener('click', archiveCurrent);
previousButton.addEventListener('click', previousEpisode);
nextButton.addEventListener('click', nextEpisode);
historyDetails.addEventListener('toggle', () => {
  if (historyDetails.open) void loadHistory();
});
readerLink.addEventListener('click', pauseCurrent);
playbackButton.addEventListener('click', () => wantsPlayback ? pauseCurrent() : playCurrent());
backButton.addEventListener('click', () => skipBy(-15));
forwardButton.addEventListener('click', () => skipBy(15));
timeline.addEventListener('input', () => {
  scrubbing = true;
  showPosition();
});
timeline.addEventListener('change', () => {
  scrubbing = false;
  seekEpisode(Number(timeline.value));
});
timeline.addEventListener('blur', () => {
  scrubbing = false;
  showPosition();
});
timelineRetry.addEventListener('click', () => void loadTimeline());
retryButton.addEventListener('click', () => retry?.());
markAudioCut.hidden = !diagnosePlayback;
markAudioCut.addEventListener('click', () => reportPlayback('heard-cut'));
settingsForm.addEventListener('submit', saveSettings);
speedSelect.value = String(speed);
speedSelect.addEventListener('change', changeSpeed);
initSettings();
initToggle(autoplay, 'autoplay');
initToggle(autoArchive, 'auto-archive');
setMediaAction('play', playCurrent);
setMediaAction('pause', pauseCurrent);
setMediaAction('stop', pauseCurrent);

async function loadInbox() {
  showStatus('Loading Inbox…');
  try {
    ({ articles: inbox } = await requestJson('/api/inbox'));
  } catch (error) {
    if (!replay) showStatus(error.message, loadInbox);
    return;
  }
  if (replay) {
    episodeIndex = 0;
    updateActions();
    renderQueue();
    return;
  }
  if (!inbox.length) {
    episodeIndex = 0;
    updateActions();
    renderQueue();
    clearPosition();
    void updatePlaybackContext('clear');
    showStatus('Your Reader Inbox is empty.');
    return;
  }
  const saved = readPosition();
  const index = inbox.findIndex(item => item.id === saved?.article);
  if (index > 0) {
    // Resume the saved article first, then give older articles left in Inbox another turn.
    inbox = [...inbox.slice(index), ...inbox.slice(0, index)];
  }
  await selectEpisode(0, false, index >= 0 ? saved : undefined);
}

void loadInbox();
