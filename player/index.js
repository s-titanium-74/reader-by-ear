import './player.css';

const partNames = { title: 'Title', summary: 'Summary', body: 'Body' };
const storageKey = 'reader-by-ear:position';
const audio = document.querySelector('#player');
const title = document.querySelector('#episode');
const partLabel = document.querySelector('#part');
const position = document.querySelector('#position');
const status = document.querySelector('#status');
const laterButton = document.querySelector('#later');
const archiveButton = document.querySelector('#archive');
const jumpButton = document.querySelector('#jump');
const pauseButton = document.querySelector('#pause');
const retryButton = document.querySelector('#retry');
const mediaSession = navigator.mediaSession;

let inbox = [];
let episodeIndex = -1;
let episode;
let trackIndex = -1;
let offsetToSeek = null;
let partStart = 0;
let selection = 0;
let retry;
let wantsPlayback = false;
let moving = false;
const manifests = new Map();
const warmingEpisodes = new Set();
const warmedTracks = new Map();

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
    throw new Error(data?.error || 'The player could not connect. Retry.');
  }
  return data;
}

function getEpisode(id) {
  if (!manifests.has(id)) {
    manifests.set(id, requestJson(`/api/episodes/${encodeURIComponent(id)}`).catch(error => {
      manifests.delete(id);
      throw error;
    }));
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
  const track = episode?.tracks[trackIndex];
  if (!track) return;
  const chunkSeconds = currentOffset();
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

function showPosition() {
  const seconds = Math.floor(partStart + currentOffset());
  position.textContent = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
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
  const canMove = Boolean(item) && !moving;
  laterButton.disabled = !canMove;
  archiveButton.disabled = !canMove;
  pauseButton.disabled = moving || !track;
  jumpButton.disabled = moving || !track || track.part === 'body'
    || !episode.tracks.some(track => track.part === 'summary');
  audio.controls = !moving;
  setMediaAction('nexttrack', canMove ? archiveCurrent : null);
}

function playCurrent() {
  if (moving || trackIndex < 0) return;
  wantsPlayback = true;
  if (!audio.hasAttribute('src')) return;
  const playingSelection = selection;
  audio.play().catch(error => {
    if (selection !== playingSelection || moving || retry || error.name === 'AbortError' || audio.error) return;
    wantsPlayback = false;
    showStatus('Playback could not start. Press Play to continue.');
  });
}

function pauseCurrent() {
  wantsPlayback = false;
  audio.pause();
  savePosition();
}

function stopTrack() {
  trackIndex = -1;
  offsetToSeek = null;
  audio.pause();
  audio.removeAttribute('src');
  audio.load();
  audio.hidden = true;
  partLabel.hidden = true;
  position.hidden = true;
  if (mediaSession) mediaSession.playbackState = 'none';
}

function warmTrack(track) {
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
    }).catch(() => {
      warmedTracks.delete(track.url);
    });
    warmedTracks.set(track.url, done);
  }
  return warmedTracks.get(track.url);
}

async function selectTrack(index, start = 0, offset = 0) {
  const track = episode.tracks[index];
  const selected = ++selection;
  trackIndex = index;
  partStart = start;
  offsetToSeek = offset;
  audio.hidden = false;
  partLabel.hidden = false;
  position.hidden = false;
  partLabel.textContent = partNames[track.part];
  showStatus('Preparing audio…');
  showPosition();
  savePosition();
  updateActions();

  if (mediaSession && typeof MediaMetadata === 'function') {
    mediaSession.metadata = new MediaMetadata({ title: episode.title, artist: partNames[track.part] });
  }
  const warm = warmedTracks.get(track.url);
  if (warm) {
    audio.removeAttribute('src');
    audio.load();
    await warm;
  }
  if (selected !== selection) return;
  audio.src = track.url;
  audio.load();
  if (wantsPlayback) playCurrent();
}

async function selectEpisode(index, play = false, saved) {
  const selected = ++selection;
  const item = inbox[index];
  stopTrack();
  wantsPlayback = play;
  episode = undefined;
  episodeIndex = index;
  title.textContent = item.title;
  updateActions();
  showStatus('Loading article…');

  let manifest;
  try {
    manifest = await getEpisode(item.id);
  } catch (error) {
    if (selected === selection) {
      updateActions(item);
      showStatus(error.message, () => selectEpisode(index, play, saved));
    }
    return;
  }
  if (selected !== selection) return;

  episode = manifest;
  title.textContent = manifest.title;
  const sameVersion = saved?.version === manifest.version;
  const restoredTrack = manifest.tracks.findIndex(track =>
    track.part === saved?.part && track.chunk === (sameVersion ? saved.chunk : 0));
  if (sameVersion && restoredTrack >= 0) {
    await selectTrack(restoredTrack, saved.seconds - saved.chunkSeconds, saved.chunkSeconds);
  } else {
    await selectTrack(Math.max(0, restoredTrack));
  }
}

async function moveCurrent(location, play = wantsPlayback || !audio.paused) {
  const item = inbox[episodeIndex];
  if (moving || archiveButton.disabled || !item) return;
  moving = true;
  pauseCurrent();
  updateActions();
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
    showStatus(error.message, () => moveCurrent(location, play));
    return;
  }

  moving = false;
  manifests.delete(item.id);
  for (const track of episode?.tracks ?? []) warmedTracks.delete(track.url);
  inbox.splice(episodeIndex, 1);
  clearPosition();
  if (episodeIndex < inbox.length) {
    await selectEpisode(episodeIndex, play);
    return;
  }

  ++selection;
  stopTrack();
  episode = undefined;
  title.textContent = 'Reader Inbox';
  updateActions();
  showStatus('You reached the end of the Inbox.');
}

function archiveCurrent() {
  void moveCurrent('archive');
}

function jumpToBody() {
  if (jumpButton.disabled) return;
  void selectTrack(episode.tracks.findIndex(track => track.part === 'body'));
}

async function warmEpisode(item) {
  warmingEpisodes.add(item.id);
  try {
    const manifest = await getEpisode(item.id);
    for (const track of manifest.tracks) {
      if (inbox.indexOf(item) <= episodeIndex) break;
      await warmTrack(track);
    }
  } catch {
    // Playback can retry a manifest that failed to prefetch.
  } finally {
    warmingEpisodes.delete(item.id);
  }
}

function prefetchSuccessors() {
  const tracks = episode?.tracks;
  if (!tracks || trackIndex < 0) return;
  const nextTrack = tracks[trackIndex + 1];
  if (nextTrack) void warmTrack(nextTrack);
  for (const item of inbox.slice(episodeIndex + 1, episodeIndex + 3)) {
    if (!warmingEpisodes.has(item.id)) void warmEpisode(item);
  }
}

function isCurrentTrack() {
  const track = episode?.tracks[trackIndex];
  return track && audio.currentSrc === new URL(track.url, document.baseURI).href;
}

audio.addEventListener('loadedmetadata', () => {
  if (offsetToSeek === null || !isCurrentTrack()) return;
  if (offsetToSeek > 0) {
    audio.currentTime = Math.min(offsetToSeek, Math.max(0, audio.duration - 0.05));
  }
  offsetToSeek = null;
  showPosition();
  if (!retry) showStatus('');
});

audio.addEventListener('timeupdate', () => {
  if (!isCurrentTrack()) return;
  showPosition();
  savePosition();
});
audio.addEventListener('seeked', savePosition);
audio.addEventListener('playing', () => {
  if (!isCurrentTrack()) return;
  if (moving) {
    audio.pause();
    return;
  }
  wantsPlayback = true;
  if (!retry) showStatus('');
  if (mediaSession) mediaSession.playbackState = 'playing';
  prefetchSuccessors();
});
audio.addEventListener('pause', () => {
  if (isCurrentTrack() && audio.paused && !audio.ended) {
    wantsPlayback = false;
    savePosition();
  }
  if (mediaSession) mediaSession.playbackState = 'paused';
});
audio.addEventListener('error', () => {
  if (moving || trackIndex < 0 || !audio.error) return;
  const offset = currentOffset();
  showStatus('Audio could not load. Retry, or refresh to sign in again.', () => {
    wantsPlayback = true;
    void selectTrack(trackIndex, partStart, offset);
  });
});
audio.addEventListener('ended', () => {
  if (moving || !isCurrentTrack()) return;
  const current = episode.tracks[trackIndex];
  const next = episode.tracks[trackIndex + 1];
  wantsPlayback = true;
  if (next) {
    const start = next.part === current.part ? partStart + audio.currentTime : 0;
    void selectTrack(trackIndex + 1, start);
  } else {
    void moveCurrent('archive', true);
  }
});

document.addEventListener('visibilitychange', () => {
  if (document.hidden) savePosition();
});
window.addEventListener('pagehide', savePosition);
laterButton.addEventListener('click', () => void moveCurrent('later'));
archiveButton.addEventListener('click', archiveCurrent);
jumpButton.addEventListener('click', jumpToBody);
pauseButton.addEventListener('click', pauseCurrent);
retryButton.addEventListener('click', () => retry?.());
setMediaAction('play', playCurrent);
setMediaAction('pause', pauseCurrent);
setMediaAction('stop', pauseCurrent);

async function loadInbox() {
  showStatus('Loading Inbox…');
  try {
    ({ articles: inbox } = await requestJson('/api/inbox'));
  } catch (error) {
    showStatus(error.message, loadInbox);
    return;
  }
  if (!inbox.length) {
    clearPosition();
    showStatus('Your Reader Inbox is empty.');
    return;
  }
  const saved = readPosition();
  const index = inbox.findIndex(item => item.id === saved?.article);
  await selectEpisode(Math.max(0, index), false, index >= 0 ? saved : undefined);
}

void loadInbox();
