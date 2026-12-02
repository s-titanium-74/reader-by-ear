const episodes = [
  {
    id: 'first',
    title: 'First sample article',
    parts: ['title', 'summary', 'body'],
  },
  {
    id: 'second',
    title: 'Second sample article',
    parts: ['title', 'body'],
  },
];

const partNames = { title: 'Title', summary: 'Summary', body: 'Body' };
const tracks = episodes.flatMap((episode) => episode.parts.map((part) => ({
  episode,
  part,
  url: new URL(`./audio/${episode.id}-${part}.wav`, document.baseURI).href,
})));
const storageKey = 'reader-by-ear:phase-0:position';

const audio = document.querySelector('#player');
const title = document.querySelector('#episode');
const partLabel = document.querySelector('#part');
const position = document.querySelector('#position');
const status = document.querySelector('#status');
const nextButton = document.querySelector('#next');
const restartButton = document.querySelector('#restart');
const mediaSession = navigator.mediaSession;

let trackIndex = 0;
let pendingOffset = null;
let loadId = 0;

function readPosition() {
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey));
    if (!saved || !Number.isFinite(saved.seconds) || saved.seconds < 0) return null;

    const index = tracks.findIndex(({ episode, part }) => (
      episode.id === saved.episode && part === saved.part
    ));
    return index < 0 ? null : { index, seconds: saved.seconds };
  } catch {
    return null;
  }
}

function currentSeconds() {
  return pendingOffset ?? audio.currentTime;
}

function savePosition() {
  if (audio.ended) return;

  const { episode, part } = tracks[trackIndex];
  try {
    localStorage.setItem(storageKey, JSON.stringify({
      episode: episode.id,
      part,
      seconds: currentSeconds(),
    }));
  } catch {
    // Playback still works when browser storage is blocked.
  }
}

function showPosition() {
  const seconds = Math.floor(currentSeconds());
  const minutes = Math.floor(seconds / 60);
  position.textContent = `${minutes}:${String(seconds % 60).padStart(2, '0')}`;
}

function nextEpisodeIndex() {
  return tracks.findIndex(({ episode }, index) => (
    index > trackIndex && episode !== tracks[trackIndex].episode
  ));
}

function setMediaAction(action, handler) {
  try {
    mediaSession?.setActionHandler(action, handler);
  } catch {
    // Register other actions even if this browser does not support this one.
  }
}

function playCurrent() {
  const requestLoadId = loadId;
  audio.play().catch((error) => {
    if (requestLoadId !== loadId || error.name === 'AbortError' || audio.error) return;
    status.textContent = 'Playback could not start. Press Play to continue.';
  });
}

function selectTrack(index, seconds = 0, play = false) {
  loadId += 1;
  trackIndex = index;
  pendingOffset = seconds;
  const { episode, part, url } = tracks[index];

  audio.src = url;
  // Explicitly reset the element when restarting the currently selected file.
  audio.load();
  title.textContent = episode.title;
  partLabel.textContent = partNames[part];
  nextButton.disabled = nextEpisodeIndex() < 0;
  status.textContent = '';
  showPosition();
  savePosition();

  if (mediaSession && typeof MediaMetadata === 'function') {
    mediaSession.metadata = new MediaMetadata({ title: episode.title, artist: partNames[part] });
  }
  setMediaAction('nexttrack', nextButton.disabled ? null : nextEpisode);
  if (play) playCurrent();
}

function nextEpisode() {
  const index = nextEpisodeIndex();
  if (index >= 0) selectTrack(index, 0, !audio.paused);
}

audio.addEventListener('loadedmetadata', () => {
  if (pendingOffset === null || audio.currentSrc !== tracks[trackIndex].url) return;

  if (pendingOffset > 0) audio.currentTime = Math.min(pendingOffset, audio.duration);
  pendingOffset = null;
  showPosition();
});

audio.addEventListener('timeupdate', () => {
  showPosition();
  savePosition();
});
audio.addEventListener('seeked', savePosition);
audio.addEventListener('playing', () => {
  status.textContent = '';
  if (mediaSession) mediaSession.playbackState = 'playing';
});
audio.addEventListener('pause', () => {
  if (mediaSession) mediaSession.playbackState = 'paused';
  savePosition();
});
audio.addEventListener('error', () => {
  status.textContent = 'The audio file could not be loaded. Reload the page to try again.';
});
audio.addEventListener('ended', () => {
  if (trackIndex < tracks.length - 1) {
    selectTrack(trackIndex + 1, 0, true);
    return;
  }

  if (mediaSession) mediaSession.playbackState = 'none';
  try {
    localStorage.removeItem(storageKey);
  } catch {
    // Storage may be blocked.
  }
  status.textContent = 'Both sample articles finished.';
});

document.addEventListener('visibilitychange', () => {
  if (document.hidden) savePosition();
});
window.addEventListener('pagehide', savePosition);
nextButton.addEventListener('click', nextEpisode);
restartButton.addEventListener('click', () => selectTrack(0));
setMediaAction('play', playCurrent);
setMediaAction('pause', () => audio.pause());

const saved = readPosition();
selectTrack(saved?.index ?? 0, saved?.seconds ?? 0);
