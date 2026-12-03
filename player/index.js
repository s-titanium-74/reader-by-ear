import './player.css';

const partNames = { title: 'Title', summary: 'Summary', body: 'Body' };
const storageKey = 'reader-by-ear:position';
const audio = document.querySelector('#player');
const title = document.querySelector('#episode');
const partLabel = document.querySelector('#part');
const position = document.querySelector('#position');
const status = document.querySelector('#status');
const nextButton = document.querySelector('#next');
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
let nextEpisodeWarm;
let nextAudioWarm;
let wantsPlayback = false;
const manifests = new Map();

async function requestJson(path) {
  const response = await fetch(path, { headers: { Accept: 'application/json' } });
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
  if (!track || audio.ended) return;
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

function updateNext() {
  nextButton.disabled = episodeIndex < 0 || episodeIndex + 1 >= inbox.length;
  setMediaAction('nexttrack', nextButton.disabled ? null : nextEpisode);
}

function playCurrent() {
  wantsPlayback = true;
  if (trackIndex < 0) return;
  const playingSelection = selection;
  audio.play().catch(error => {
    if (selection !== playingSelection || error.name === 'AbortError' || audio.error) return;
    showStatus('Playback could not start. Press Play to continue.');
  });
}

function pauseCurrent() {
  wantsPlayback = false;
  audio.pause();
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

async function warmAudio(track) {
  const response = await fetch(track.url, { headers: { Range: 'bytes=0-0' } });
  if (!response.ok || response.redirected) throw new Error('Audio is unavailable.');
  await response.arrayBuffer();
}

async function selectTrack(index, start = 0, offset = 0) {
  const track = episode.tracks[index];
  const selected = ++selection;
  const warm = nextAudioWarm?.url === track.url ? nextAudioWarm.done : undefined;
  if (warm) {
    showStatus('Preparing audio…');
    await warm;
  }
  if (selected !== selection) return;

  trackIndex = index;
  partStart = start;
  offsetToSeek = offset;
  audio.src = track.url;
  audio.load();
  audio.hidden = false;
  partLabel.hidden = false;
  position.hidden = false;
  partLabel.textContent = partNames[track.part];
  showStatus('Preparing audio…');
  showPosition();
  savePosition();

  if (mediaSession && typeof MediaMetadata === 'function') {
    mediaSession.metadata = new MediaMetadata({ title: episode.title, artist: partNames[track.part] });
  }
  if (wantsPlayback) playCurrent();
}

async function selectEpisode(index, play = false, saved) {
  const selected = ++selection;
  const item = inbox[index];
  const warm = nextEpisodeWarm?.id === item.id ? nextEpisodeWarm.done : undefined;
  stopTrack();
  wantsPlayback = play;
  episode = undefined;
  episodeIndex = index;
  nextEpisodeWarm = undefined;
  nextAudioWarm = undefined;
  title.textContent = item.title;
  updateNext();
  showStatus('Loading article…');

  let manifest;
  try {
    await warm;
    if (selected !== selection) return;
    manifest = await getEpisode(item.id);
  } catch (error) {
    if (selected === selection) {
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

function nextEpisode() {
  if (episode?.tracks[trackIndex] && !audio.ended) savePosition();
  if (episodeIndex + 1 < inbox.length) {
    void selectEpisode(episodeIndex + 1, wantsPlayback);
  }
}

function prefetchSuccessors() {
  const tracks = episode?.tracks;
  if (!tracks || trackIndex < 0) return;
  const nextTrack = tracks[trackIndex + 1];
  if (nextTrack && nextAudioWarm?.url !== nextTrack.url) {
    nextAudioWarm = { url: nextTrack.url, done: warmAudio(nextTrack).catch(() => {}) };
  }

  // Give the next article the available playback time of the last two chunks.
  const nextArticle = inbox[episodeIndex + 1];
  if (!nextArticle || trackIndex < tracks.length - 2 || nextEpisodeWarm?.id === nextArticle.id) return;
  const done = getEpisode(nextArticle.id).then(manifest => warmAudio(manifest.tracks[0])).catch(() => {});
  nextEpisodeWarm = { id: nextArticle.id, done };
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
  wantsPlayback = true;
  showStatus('');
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
  if (trackIndex < 0 || !audio.error) return;
  const offset = currentOffset();
  showStatus('Audio could not load. Retry, or refresh to sign in again.', () => {
    wantsPlayback = true;
    void selectTrack(trackIndex, partStart, offset);
  });
});
audio.addEventListener('ended', () => {
  if (!isCurrentTrack()) return;
  const current = episode.tracks[trackIndex];
  const next = episode.tracks[trackIndex + 1];
  wantsPlayback = true;
  if (next) {
    const start = next.part === current.part ? partStart + audio.currentTime : 0;
    void selectTrack(trackIndex + 1, start);
  } else if (episodeIndex + 1 < inbox.length) {
    nextEpisode();
  } else {
    wantsPlayback = false;
    if (mediaSession) mediaSession.playbackState = 'none';
    clearPosition();
    showStatus('You reached the end of the Inbox.');
  }
});

document.addEventListener('visibilitychange', () => {
  if (document.hidden) savePosition();
});
window.addEventListener('pagehide', savePosition);
nextButton.addEventListener('click', nextEpisode);
retryButton.addEventListener('click', () => retry?.());
setMediaAction('play', playCurrent);
setMediaAction('pause', pauseCurrent);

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
