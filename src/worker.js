import { createRemoteJWKSet, jwksCache, jwtVerify } from 'jose';
import { prepareEpisode, serveAudio } from './audio.js';
import { expireAudio } from './audio-retention.js';
import { handleMcp } from './mcp.js';
import { historyManifest, listHistory, recordPlayback } from './playback.js';
import { playbackPreferences } from './preferences.js';
import { getArticle, getInbox, moveArticle, RequestError } from './reader.js';

const privateHeaders = { 'Cache-Control': 'private, no-store' };
const accessKeys = new Map();

async function isOwner(request, env) {
  const token = request.headers.get('Cf-Access-Jwt-Assertion');
  const { ACCESS_TEAM_DOMAIN, ACCESS_AUD, ACCESS_OWNER_EMAIL } = env;
  if (!token || !ACCESS_TEAM_DOMAIN || !ACCESS_AUD || !ACCESS_OWNER_EMAIL) return false;

  try {
    if (!accessKeys.has(ACCESS_TEAM_DOMAIN)) accessKeys.set(ACCESS_TEAM_DOMAIN, {});
    const keys = createRemoteJWKSet(new URL('/cdn-cgi/access/certs', ACCESS_TEAM_DOMAIN), {
      [jwksCache]: accessKeys.get(ACCESS_TEAM_DOMAIN),
    });
    const { payload } = await jwtVerify(token, keys, {
      issuer: ACCESS_TEAM_DOMAIN,
      audience: ACCESS_AUD,
      algorithms: ['RS256'],
      requiredClaims: ['exp', 'email'],
    });
    return typeof payload.email === 'string'
      && payload.email.toLowerCase() === ACCESS_OWNER_EMAIL.toLowerCase();
  } catch {
    return false;
  }
}

function errorResponse(status, message) {
  return Response.json({ error: message }, { status, headers: privateHeaders });
}

async function recordPlaybackDiagnostic(request) {
  const length = Number(request.headers.get('Content-Length'));
  if (request.headers.get('Origin') !== new URL(request.url).origin
    || !Number.isInteger(length) || length < 1 || length > 1024) {
    return errorResponse(400, 'Invalid playback diagnostic.');
  }
  const { event, part, waitMs, position, speed, readyState, hidden, source } = await request.json().catch(() => null) ?? {};
  if (!['waiting', 'resumed', 'heard-cut'].includes(event)
    || !['title', 'summary'].includes(part) || !['buffer', 'stream'].includes(source)
    || ![0.75, 1, 1.25, 1.5, 2].includes(speed) || ![0, 1, 2, 3, 4].includes(readyState)
    || !Number.isFinite(position) || position < 0 || position > 3600
    || !Number.isInteger(waitMs) || waitMs < 0 || waitMs > 300_000 || typeof hidden !== 'boolean') {
    return errorResponse(400, 'Invalid playback diagnostic.');
  }
  console.info('Playback diagnostic', { event, part, waitMs, position, speed, readyState, hidden, source });
  return new Response(null, { status: 204, headers: privateHeaders });
}

export default {
  async scheduled(controller, env) {
    await expireAudio(env, controller.scheduledTime);
  },

  async fetch(request, env) {
    if (!await isOwner(request, env)) return errorResponse(403, 'Owner sign-in required.');

    const { pathname, searchParams } = new URL(request.url);
    if (pathname !== '/mcp' && !pathname.startsWith('/api/')) return env.ASSETS.fetch(request);
    try {
      if (pathname === '/mcp') return await handleMcp(request, env);
      if (request.method === 'POST' && pathname === '/api/playback') {
        const origin = request.headers.get('Origin');
        if (origin && origin !== new URL(request.url).origin) {
          return errorResponse(403, 'Playback requires a same-origin request.');
        }
        await recordPlayback(env, await request.json().catch(() => null));
        return new Response(null, { status: 204, headers: privateHeaders });
      }
      if (request.method === 'GET' && pathname === '/api/history') {
        return Response.json({ articles: await listHistory(env) }, { headers: privateHeaders });
      }
      const history = /^\/api\/history\/([a-zA-Z0-9_-]+)$/.exec(pathname);
      if (history && request.method === 'GET') {
        return Response.json(await historyManifest(env, history[1]), { headers: privateHeaders });
      }
      if (request.method === 'POST' && pathname === '/api/playback-diagnostics') {
        return await recordPlaybackDiagnostic(request);
      }
      if (request.method === 'GET' && pathname === '/api/inbox') {
        const articles = await getInbox(env.READWISE_TOKEN);
        return Response.json({ articles }, { headers: privateHeaders });
      }
      const episode = /^\/api\/episodes\/([a-zA-Z0-9_-]+)$/.exec(pathname);
      if (episode && request.method === 'GET') {
        const article = await getArticle(env.READWISE_TOKEN, episode[1]);
        const preferences = playbackPreferences({
          summaryLanguage: searchParams.get('summaryLanguage'),
          voiceJa: searchParams.get('voiceJa'),
          voiceEn: searchParams.get('voiceEn'),
        });
        const manifest = await prepareEpisode(article, env, preferences);
        return Response.json(manifest, { headers: privateHeaders });
      }
      if (episode && request.method === 'PATCH') {
        const { location } = await request.json().catch(() => null) ?? {};
        if (location !== 'later' && location !== 'archive') {
          return errorResponse(400, 'Choose Later or Archive.');
        }
        await moveArticle(env.READWISE_TOKEN, episode[1], location);
        return Response.json({ location }, { headers: privateHeaders });
      }
      const audio = /^\/api\/(audio|cached-audio)\/([0-9a-f]{64})\/(\d+)$/.exec(pathname);
      if (audio && ['GET', 'HEAD'].includes(request.method)) {
        return await serveAudio(request, env, audio[2], Number(audio[3]), audio[1] === 'cached-audio');
      }
      return errorResponse(404, 'This endpoint does not exist.');
    } catch (error) {
      if (error instanceof RequestError) return errorResponse(error.status, error.message);
      console.error('Reader playback request failed', { errorType: error?.name });
      return errorResponse(502, 'The request could not be completed. Retry.');
    }
  },
};
