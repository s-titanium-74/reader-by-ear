import { hash } from './hash.js';
import { RequestError } from './reader.js';
import { getNarrationSummary } from './summary.js';
import { createSynthesizer, detectLanguage, splitText, voiceSettings } from './tts.js';

export function trackKey(articleId, { part, chunk, text }, settings) {
  return hash([articleId, part, chunk, text, settings]);
}

export function episodeManifest(details, version, tracks, cachedOnly = false) {
  const path = cachedOnly ? '/api/cached-audio' : '/api/audio';
  return {
    ...details,
    version,
    tracks: tracks.map(({ part, chunk, text }, index) => ({
      part,
      chunk,
      text,
      url: `${path}/${version}/${index}`,
    })),
  };
}

export async function prepareEpisode(article, env, preferences) {
  const articleLanguage = detectLanguage(article.body || article.summary || article.title);
  const requestedLanguage = preferences.summaryLanguage === 'auto' ? articleLanguage : preferences.summaryLanguage;
  const summary = await getNarrationSummary(article, requestedLanguage, env);
  const details = {
    id: article.id,
    title: article.title,
    readerUrl: article.readerUrl,
    summarySource: summary.source,
    publishedDate: article.publishedDate ?? null,
    siteName: article.siteName ?? null,
  };
  if (!summary.text) return { ...details, body: article.body, version: null, tracks: [] };

  const summaryLanguage = summary.source === 'reader' ? detectLanguage(summary.text) : requestedLanguage;
  const settingsFor = language => voiceSettings(language, env, language === 'ja-JP' ? preferences.voiceJa : preferences.voiceEn);
  const partSettings = { title: settingsFor(articleLanguage), summary: settingsFor(summaryLanguage) };
  const tracks = [];
  for (const [part, text] of [['title', article.title], ['summary', summary.text]]) {
    const settings = partSettings[part];
    const chunks = splitText(text, settings.language);
    for (const [chunk, text] of chunks.entries()) {
      const track = { part, chunk, text };
      tracks.push({ ...track, key: await trackKey(article.id, track, settings) });
    }
  }

  const [version, revision] = await Promise.all([
    hash(tracks.map(track => track.key)),
    hash([details, article.body]),
  ]);
  const sourceKey = `episodes/${version}.json`;
  const existing = await env.AUDIO.head(sourceKey);
  if (existing?.customMetadata?.revision !== revision) {
    const originalKey = article.body ? `episode-originals/${version}/${revision}.txt` : null;
    if (originalKey) {
      await env.AUDIO.put(originalKey, article.body, {
        onlyIf: { etagDoesNotMatch: '*' },
        customMetadata: { articleId: article.id },
      });
    }
    await env.AUDIO.put(sourceKey, JSON.stringify({ details, originalKey, tracks, partSettings }), {
      onlyIf: existing ? { etagMatches: existing.etag } : { etagDoesNotMatch: '*' },
      customMetadata: { articleId: article.id, revision },
    });
  }

  return episodeManifest({ ...details, body: article.body }, version, tracks);
}

function byteRange(header, size) {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header);
  if (!match || (!match[1] && !match[2])) return null;

  const offset = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1;
  if (offset >= size || end < offset) return null;
  return { offset, length: end - offset + 1 };
}

export async function serveAudio(request, env, version, index, cachedOnly = false) {
  const sourceKey = `episodes/${version}.json`;
  const source = await env.AUDIO.get(sourceKey);
  if (!source) throw new RequestError(404, 'This episode is unavailable. Reload the player.');
  const { tracks, partSettings, settings: legacySettings } = await source.json();
  const track = tracks[index];
  if (!track || track.part === 'body') throw new RequestError(404, 'This audio chunk does not exist.');

  const key = `audio/${track.key}.mp3`;
  let metadata = await env.AUDIO.head(key);
  if (!metadata && request.method === 'GET' && !cachedOnly) {
    const settings = partSettings?.[track.part] ?? legacySettings;
    const synthesize = createSynthesizer(env);
    const { bytes, mediaType } = await synthesize(track.text, settings.language, settings);
    const currentSource = await env.AUDIO.head(sourceKey);
    if (!currentSource) {
      throw new RequestError(404, 'This episode is unavailable. Reload the player.');
    }
    const { articleId } = currentSource.customMetadata ?? {};
    metadata = await env.AUDIO.put(key, bytes, {
      onlyIf: { etagDoesNotMatch: '*' },
      httpMetadata: { contentType: mediaType },
      customMetadata: articleId ? { articleId } : undefined,
    }) ?? await env.AUDIO.head(key);
  }
  if (!metadata) throw new RequestError(404, 'This audio chunk is not ready.');

  const headers = new Headers({
    'Content-Type': metadata.httpMetadata.contentType,
    'Cache-Control': 'private, no-store',
    'Accept-Ranges': 'bytes',
    'Content-Length': metadata.size,
    ETag: metadata.httpEtag,
  });

  const requestedRange = request.headers.get('Range');
  const ifRange = request.headers.get('If-Range');
  let range;
  if (request.method === 'GET' && requestedRange && (!ifRange || ifRange === metadata.httpEtag)) {
    range = byteRange(requestedRange, metadata.size);
    if (!range) {
      headers.set('Content-Range', `bytes */${metadata.size}`);
      headers.set('Content-Length', '0');
      return new Response(null, { status: 416, headers });
    }
    headers.set('Content-Range', `bytes ${range.offset}-${range.offset + range.length - 1}/${metadata.size}`);
    headers.set('Content-Length', range.length);
  }

  if (request.method === 'HEAD') return new Response(null, { headers });
  const object = await env.AUDIO.get(key, { range });
  if (!object) throw new RequestError(404, 'This audio chunk is unavailable. Retry.');
  return new Response(object.body, { status: range ? 206 : 200, headers });
}
