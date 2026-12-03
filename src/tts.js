import { importPKCS8, SignJWT } from 'jose';
import { RequestError } from './reader.js';

const tokenUrl = 'https://oauth2.googleapis.com/token';
const synthesizeUrl = 'https://texttospeech.googleapis.com/v1/text:synthesize';
const encoder = new TextEncoder();
export const wavenetByteLimit = 5_000;
let cachedToken;

export function voiceSettings(body, env) {
  const japanese = (body.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/gu) ?? []).length;
  const latin = (body.match(/\p{Script=Latin}/gu) ?? []).length;
  const language = japanese > 0 && japanese * 2 >= latin ? 'ja-JP' : 'en-US';
  return {
    provider: 'google',
    model: 'wavenet',
    language,
    voice: language === 'ja-JP'
      ? env.TTS_VOICE_JA || 'ja-JP-Wavenet-C'
      : env.TTS_VOICE_EN || 'en-US-Wavenet-D',
    encoding: 'MP3',
    speakingRate: 1,
  };
}

function* splitLongSentence(sentence, limit) {
  let start = 0;
  let end = 0;
  let bytes = 0;
  for (const character of sentence) {
    const width = encoder.encode(character).length;
    if (bytes + width > limit) {
      yield sentence.slice(start, end);
      start = end;
      bytes = 0;
    }
    bytes += width;
    end += character.length;
  }
  if (end > start) yield sentence.slice(start, end);
}

export function splitText(text, language) {
  const sentences = new Intl.Segmenter(language, { granularity: 'sentence' });
  const chunks = [];
  let chunk = '';
  let chunkBytes = 0;
  for (const { segment } of sentences.segment(text)) {
    const size = encoder.encode(segment).length;
    if (chunkBytes + size > wavenetByteLimit && chunk) {
      chunks.push(chunk.trim());
      chunk = '';
      chunkBytes = 0;
    }
    if (size > wavenetByteLimit) {
      for (const piece of splitLongSentence(segment, wavenetByteLimit)) {
        chunks.push(piece.trim());
      }
    } else {
      chunk += segment;
      chunkBytes += size;
    }
  }
  if (chunk) chunks.push(chunk.trim());
  return chunks.filter(Boolean);
}

async function googleToken(env) {
  const credentials = env.GOOGLE_SERVICE_ACCOUNT;
  if (!credentials) throw new RequestError(503, 'WaveNet is not configured.');
  if (cachedToken?.credentials === credentials && cachedToken.expires > Date.now()) {
    return cachedToken.value;
  }

  const account = JSON.parse(credentials);
  const key = await importPKCS8(account.private_key, 'RS256');
  const now = Math.floor(Date.now() / 1_000);
  const assertion = await new SignJWT({ scope: 'https://www.googleapis.com/auth/cloud-platform' })
    .setProtectedHeader({ alg: 'RS256', kid: account.private_key_id })
    .setIssuer(account.client_email)
    .setAudience(tokenUrl)
    .setIssuedAt(now)
    .setExpirationTime(now + 3_600)
    .sign(key);
  const response = await fetch(tokenUrl, {
    method: 'POST',
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion,
    }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new RequestError(502, 'WaveNet authentication failed. Retry.');
  const { access_token: value, expires_in: seconds } = await response.json();
  if (!value) throw new RequestError(502, 'WaveNet authentication failed. Retry.');
  cachedToken = { credentials, value, expires: Date.now() + (seconds - 60) * 1_000 };
  return value;
}

export function createSynthesizer(env) {
  return async function synthesize(text, language, settings) {
    const token = await googleToken(env);
    const response = await fetch(synthesizeUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        ...(env.GOOGLE_CLOUD_PROJECT && { 'x-goog-user-project': env.GOOGLE_CLOUD_PROJECT }),
      },
      body: JSON.stringify({
        input: { text },
        voice: { languageCode: language, name: settings.voice },
        audioConfig: { audioEncoding: settings.encoding, speakingRate: settings.speakingRate },
      }),
      signal: AbortSignal.timeout(25_000),
    });
    if (response.status === 401 && cachedToken?.value === token) cachedToken = undefined;
    if (!response.ok) throw new RequestError(502, 'WaveNet could not generate audio. Retry.');
    const { audioContent } = await response.json();
    if (!audioContent) throw new RequestError(502, 'WaveNet returned no audio. Retry.');
    const bytes = Uint8Array.from(atob(audioContent), character => character.charCodeAt(0));
    return { bytes, mediaType: 'audio/mpeg' };
  };
}
