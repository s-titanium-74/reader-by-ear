import { createRemoteJWKSet, jwksCache, jwtVerify } from 'jose';
import { prepareEpisode, serveAudio } from './audio.js';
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

export default {
  async fetch(request, env) {
    if (!await isOwner(request, env)) return errorResponse(403, 'Owner sign-in required.');

    const { pathname, searchParams } = new URL(request.url);
    if (!pathname.startsWith('/api/')) return env.ASSETS.fetch(request);
    try {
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
      const audio = /^\/api\/audio\/([0-9a-f]{64})\/(\d+)$/.exec(pathname);
      if (audio && ['GET', 'HEAD'].includes(request.method)) {
        return await serveAudio(request, env, audio[1], Number(audio[2]));
      }
      return errorResponse(404, 'This endpoint does not exist.');
    } catch (error) {
      if (error instanceof RequestError) return errorResponse(error.status, error.message);
      console.error('Reader playback request failed', { errorType: error?.name });
      return errorResponse(502, 'The request could not be completed. Retry.');
    }
  },
};
