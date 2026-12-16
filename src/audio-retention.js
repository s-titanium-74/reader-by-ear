import { trackKey } from './audio.js';
import { deletePlaybackRecords } from './playback.js';
import { getInbox, isInInbox } from './reader.js';

const dayMs = 86_400_000;
const retentionPrefix = 'audio-retention/';
const documentId = /^[a-zA-Z0-9_-]+$/;
const audioKey = /^[0-9a-f]{64}$/;

async function* objects(bucket, prefix) {
  let cursor;
  do {
    const page = await bucket.list({ prefix, cursor, include: ['customMetadata'] });
    yield* page.objects;
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
}

function ownerOf(object) {
  const id = object.customMetadata?.articleId;
  return documentId.test(id ?? '') ? id : undefined;
}

async function verifyLegacyOwner(manifest, candidates) {
  const { tracks } = manifest;
  const settingsFor = track => manifest.partSettings?.[track.part] ?? manifest.settings;
  if (!tracks.length || tracks.some(track => !audioKey.test(track.key) || !settingsFor(track))) return;
  const first = tracks[0];
  for (const id of candidates) {
    if (await trackKey(id, first, settingsFor(first)) !== first.key) continue;
    for (const track of tracks.slice(1)) {
      if (await trackKey(id, track, settingsFor(track)) !== track.key) return;
    }
    return id;
  }
}

async function inventory(bucket, inbox) {
  const byArticle = new Map();
  const clocks = new Map();
  const candidates = new Set(inbox);
  const unlinked = { manifests: 0, audio: 0, sample: [] };
  const ownersByAudio = new Map();
  const protectedAudio = new Set();
  const episodes = [];
  for await (const entry of objects(bucket, 'episodes/')) {
    const id = ownerOf(entry);
    if (id) candidates.add(id);
    episodes.push(entry.key);
  }
  for await (const entry of objects(bucket, retentionPrefix)) {
    const id = entry.key.slice(retentionPrefix.length);
    const since = Number(entry.customMetadata?.absentSince);
    if (documentId.test(id) && Number.isSafeInteger(since) && since > 0) {
      clocks.set(id, since);
      candidates.add(id);
    }
  }

  function filesFor(id) {
    if (!byArticle.has(id)) byArticle.set(id, { manifests: [], audio: [], originals: [] });
    return byArticle.get(id);
  }

  function reportUnlinked(kind, key) {
    unlinked[kind] += 1;
    if (unlinked.sample.length < 20) unlinked.sample.push(key);
  }

  for (const key of episodes) {
    const object = await bucket.get(key);
    if (!object) continue;
    const raw = await object.text();
    // Abort on a malformed manifest rather than risk deleting audio it references.
    const manifest = JSON.parse(raw);
    if (!Array.isArray(manifest?.tracks)) throw new Error('Invalid episode manifest');
    let id = ownerOf(object);
    if (!id) {
      id = await verifyLegacyOwner(manifest, candidates);
      if (id) {
        const saved = await bucket.put(key, raw, {
          onlyIf: { etagMatches: object.etag },
          customMetadata: { ...object.customMetadata, articleId: id },
        });
        if (!saved) id = undefined;
      }
    }

    if (id) filesFor(id).manifests.push(key);
    else reportUnlinked('manifests', key);
    for (const track of manifest.tracks) {
      const audio = `audio/${track.key}.mp3`;
      const owner = ownersByAudio.get(audio);
      if (!id || (owner && owner !== id)) protectedAudio.add(audio);
      else ownersByAudio.set(audio, id);
    }
  }

  for await (const entry of objects(bucket, 'audio/')) {
    const linked = ownersByAudio.get(entry.key);
    const stored = ownerOf(entry);
    if (linked && stored && linked !== stored) protectedAudio.add(entry.key);
    if (protectedAudio.has(entry.key) || (!linked && !stored)) {
      reportUnlinked('audio', entry.key);
    } else if (!linked) {
      filesFor(stored).audio.push(entry.key);
    }
  }
  for (const [key, id] of ownersByAudio) {
    if (!protectedAudio.has(key)) filesFor(id).audio.push(key);
  }
  for await (const entry of objects(bucket, 'episode-originals/')) {
    const id = ownerOf(entry);
    if (id) filesFor(id).originals.push(entry.key);
  }
  if (unlinked.manifests || unlinked.audio) console.info('Unlinked audio cache retained', unlinked);
  return { byArticle, clocks };
}

async function deleteFiles(bucket, keys) {
  for (let start = 0; start < keys.length; start += 1000) {
    await bucket.delete(keys.slice(start, start + 1000));
  }
}

export async function expireAudio(env, now = Date.now()) {
  const days = Number(env.AUDIO_RETENTION_DAYS ?? 30);
  if (!Number.isSafeInteger(days) || days < 1) throw new Error('AUDIO_RETENTION_DAYS must be a positive integer');

  // The full Reader scan must succeed before R2 metadata or objects are changed.
  const inbox = new Set((await getInbox(env.READWISE_TOKEN)).map(article => article.id));
  const bucket = env.AUDIO;
  const { byArticle, clocks } = await inventory(bucket, inbox);
  const errors = [];
  for (const id of new Set([...byArticle.keys(), ...clocks.keys()])) {
    const clock = retentionPrefix + id;
    const since = clocks.get(id);
    const files = byArticle.get(id);
    try {
      if (inbox.has(id) || !files) {
        if (!files && since !== undefined) await deletePlaybackRecords(bucket, id);
        if (since !== undefined) await bucket.delete(clock);
        continue;
      }
      if (since === undefined) {
        await bucket.put(clock, '', {
          onlyIf: { etagDoesNotMatch: '*' },
          customMetadata: { absentSince: String(now) },
        });
        continue;
      }
      if (now - since < days * dayMs) continue;

      if (!await isInInbox(env.READWISE_TOKEN, id)) {
        // Keep manifests until every MP3 deletion succeeds so legacy links survive a retry.
        await deleteFiles(bucket, files.audio);
        await deleteFiles(bucket, files.originals);
        await deleteFiles(bucket, files.manifests);
        await deletePlaybackRecords(bucket, id);
      }
      await bucket.delete(clock);
    } catch (error) {
      errors.push(error);
      console.warn('Audio cache cleanup deferred', { errorType: error?.name, status: error?.status });
    }
  }
  if (errors.length) throw new AggregateError(errors, 'Some audio cache cleanup was deferred');
}
