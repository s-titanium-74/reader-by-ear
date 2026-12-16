import { episodeManifest } from './audio.js';
import { RequestError } from './reader.js';

const currentKey = 'playback/current';
const historyPrefix = 'playback/history/';
const documentId = /^[a-zA-Z0-9_-]+$/;
const episodeVersion = /^[a-f0-9]{64}$/;

async function writePlayback(write) {
  try {
    return await write();
  } catch (error) {
    if (!error?.message?.endsWith('(10058)')) throw error;
    await new Promise(resolve => setTimeout(resolve, 1_100));
    return write();
  }
}

async function readEpisode(bucket, id, version) {
  if (!episodeVersion.test(version ?? '')) return null;
  const object = await bucket.get(`episodes/${version}.json`);
  if (!object) return null;
  const episode = await object.json();
  if (object.customMetadata?.articleId !== id || episode.details?.id !== id
    || !episode.tracks?.length) return null;
  return episode;
}

async function cachedEpisode(bucket, id, version) {
  const episode = await readEpisode(bucket, id, version);
  if (!episode) return null;
  // Keep the number of simultaneous R2 operations bounded for long episodes.
  for (let i = 0; i < episode.tracks.length; i += 5) {
    const keys = episode.tracks.slice(i, i + 5).map(track => `audio/${track.key}.mp3`);
    const tracks = await Promise.all(keys.map(key => bucket.head(key)));
    if (tracks.some(track => !track?.size)) return null;
  }
  return episode;
}

function articleMetadata({ details: { id, title, readerUrl } }) {
  return { id, title, readerUrl };
}

export async function recordPlayback(env, data) {
  const { id, version, state } = data ?? {};
  const bucket = env.AUDIO;
  if (state === 'clear') {
    await writePlayback(() => bucket.delete(currentKey));
    return;
  }
  if (typeof id !== 'string' || !documentId.test(id)
    || typeof version !== 'string' || !episodeVersion.test(version)
    || !['paused', 'playing', 'finished'].includes(state)) {
    throw new RequestError(400, 'Invalid playback state.');
  }
  if (!await readEpisode(bucket, id, version)) {
    throw new RequestError(404, 'This episode is unavailable.');
  }

  const current = JSON.stringify({ id, version, state });
  if (state !== 'finished') {
    await writePlayback(() => bucket.put(currentKey, current));
    return;
  }

  const selected = await bucket.get(currentKey);
  const context = await selected?.json();
  const completedAt = new Date().toISOString();
  await writePlayback(() => bucket.put(historyPrefix + id, '', {
    customMetadata: { version, completedAt },
  }));
  if (!selected || (context?.id === id && context.version === version)) {
    await writePlayback(() => bucket.put(currentKey, current, {
      onlyIf: selected ? { etagMatches: selected.etag } : { etagDoesNotMatch: '*' },
    }));
  }
}

export async function listHistory(env, limit = Infinity) {
  const bucket = env.AUDIO;
  const entries = [];
  let cursor;
  do {
    const page = await bucket.list({ prefix: historyPrefix, cursor, include: ['customMetadata'] });
    entries.push(...page.objects);
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);

  entries.sort((a, b) => (b.customMetadata?.completedAt ?? '').localeCompare(a.customMetadata?.completedAt ?? '')
    || a.key.localeCompare(b.key));
  const articles = [];
  for (const entry of entries) {
    if (articles.length >= limit) break;
    const { version, completedAt } = entry.customMetadata ?? {};
    if (!completedAt) continue;
    const episode = await cachedEpisode(bucket, entry.key.slice(historyPrefix.length), version);
    if (episode) articles.push({ ...articleMetadata(episode), completedAt });
  }
  return articles;
}

async function readHistoryEpisode(bucket, id) {
  const entry = await bucket.head(historyPrefix + id);
  const version = entry?.customMetadata?.version;
  const episode = await cachedEpisode(bucket, id, version);
  return episode && { episode, version };
}

async function originalText(bucket, { originalKey }) {
  if (originalKey) return (await bucket.get(originalKey))?.text();
}

export async function historyManifest(env, id) {
  const entry = await readHistoryEpisode(env.AUDIO, id);
  if (!entry) throw new RequestError(404, 'This episode is no longer available in listening history.');
  const body = await originalText(env.AUDIO, entry.episode) ?? '';
  return episodeManifest({ ...entry.episode.details, body }, entry.version, entry.episode.tracks, true);
}

async function readCurrent(bucket) {
  return await (await bucket.get(currentKey))?.json();
}

export async function currentArticle(env) {
  const context = await readCurrent(env.AUDIO);
  if (!context) return null;
  const episode = await cachedEpisode(env.AUDIO, context.id, context.version);
  return episode && { ...articleMetadata(episode), state: context.state };
}

export async function articleDetails(env, id, source) {
  if (typeof id !== 'string' || !documentId.test(id) || !['narration', 'original'].includes(source)) return null;
  const bucket = env.AUDIO;
  const context = await readCurrent(bucket);
  const current = context?.id === id ? await cachedEpisode(bucket, id, context.version) : null;
  const episode = current ?? (await readHistoryEpisode(bucket, id))?.episode;
  if (!episode) return null;
  const text = source === 'narration'
    ? episode.tracks.map(track => track.text).join('\n\n')
    : await originalText(bucket, episode);
  return text ? { ...articleMetadata(episode), text } : null;
}

export async function deletePlaybackRecords(bucket, id) {
  await writePlayback(() => bucket.delete(historyPrefix + id));
  const selected = await bucket.get(currentKey);
  if ((await selected?.json())?.id === id) {
    await writePlayback(() => bucket.put(currentKey, 'null', { onlyIf: { etagMatches: selected.etag } }));
  }
}
