import { RequestError } from './reader.js';
import { createSynthesizer, splitText, voiceSettings } from './tts.js';

const encoder = new TextEncoder();

async function hash(value) {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(JSON.stringify(value)));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

export async function prepareEpisode(article, env) {
  const settings = voiceSettings(article.body, env);
  const tracks = [];
  for (const part of ['title', 'summary', 'body']) {
    const chunks = splitText(article[part], settings.language);
    for (const [chunk, text] of chunks.entries()) {
      const key = await hash([article.id, part, chunk, text, settings]);
      tracks.push({ part, chunk, text, key });
    }
  }

  const version = await hash(tracks.map(track => track.key));
  const sourceKey = `episodes/${version}.json`;
  if (!await env.AUDIO.head(sourceKey)) {
    await env.AUDIO.put(sourceKey, JSON.stringify({ tracks, settings }), {
      onlyIf: { etagDoesNotMatch: '*' },
    });
  }

  return {
    id: article.id,
    title: article.title,
    version,
    tracks: tracks.map(({ part, chunk }, index) => ({
      part,
      chunk,
      url: `/api/audio/${version}/${index}`,
    })),
  };
}

function byteRange(header, size) {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header);
  if (!match || (!match[1] && !match[2])) return null;

  const offset = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1;
  if (offset >= size || end < offset) return null;
  return { offset, length: end - offset + 1 };
}

export async function serveAudio(request, env, version, index) {
  const source = await env.AUDIO.get(`episodes/${version}.json`);
  if (!source) throw new RequestError(404, 'This episode is unavailable. Reload the player.');
  const { tracks, settings } = await source.json();
  const track = tracks[index];
  if (!track) throw new RequestError(404, 'This audio chunk does not exist.');

  const key = `audio/${track.key}.mp3`;
  let metadata = await env.AUDIO.head(key);
  if (!metadata && request.method === 'GET') {
    const synthesize = createSynthesizer(env);
    const { bytes, mediaType } = await synthesize(track.text, settings.language, settings);
    metadata = await env.AUDIO.put(key, bytes, {
      onlyIf: { etagDoesNotMatch: '*' },
      httpMetadata: { contentType: mediaType },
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
