import { importPKCS8, SignJWT } from 'jose';
import { RequestError } from './reader.js';

const tokenUrl = 'https://oauth2.googleapis.com/token';
const synthesizeUrl = 'https://texttospeech.googleapis.com/v1/text:synthesize';
const encoder = new TextEncoder();
const googleTtsByteLimit = 5_000;
const chirpRetrySentenceBytes = 180;
const waveNetFallback = { 'ja-JP': 'ja-JP-Wavenet-C', 'en-US': 'en-US-Wavenet-D' };
const googleErrorStatuses = new Set([
  'INVALID_ARGUMENT', 'RESOURCE_EXHAUSTED', 'UNAUTHENTICATED', 'PERMISSION_DENIED',
  'FAILED_PRECONDITION', 'NOT_FOUND', 'DEADLINE_EXCEEDED', 'INTERNAL', 'UNAVAILABLE',
]);
let cachedToken;

export function detectLanguage(text) {
  const japanese = (text.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/gu) ?? []).length;
  const latin = (text.match(/\p{Script=Latin}/gu) ?? []).length;
  return japanese > 0 && japanese * 2 >= latin ? 'ja-JP' : 'en-US';
}

export function voiceSettings(language, env, speaker) {
  const override = language === 'ja-JP' ? env.TTS_VOICE_JA : env.TTS_VOICE_EN;
  const defaultVoice = override || `${language}-Chirp3-HD-Charon`;
  const voice = speaker ? `${language}-Chirp3-HD-${speaker}` : defaultVoice;
  const chirp = voice.includes('-Chirp3-HD-');
  return {
    provider: 'google',
    model: chirp ? 'chirp3-hd' : 'wavenet',
    language,
    voice,
    encoding: 'MP3',
    ...(!chirp && { speakingRate: 1 }),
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
    if (chunkBytes + size > googleTtsByteLimit && chunk) {
      chunks.push(chunk.trim());
      chunk = '';
      chunkBytes = 0;
    }
    if (size > googleTtsByteLimit) {
      for (const piece of splitLongSentence(segment, googleTtsByteLimit)) {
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

function shortenChirpSentences(text, language) {
  const sentences = new Intl.Segmenter(language, { granularity: 'sentence' });
  const words = new Intl.Segmenter(language, { granularity: 'word' });
  const stop = language === 'ja-JP' ? '。' : '.';
  const size = value => encoder.encode(value).length;

  return Array.from(sentences.segment(text), ({ segment }) => {
    const sentence = segment.trimEnd();
    if (size(sentence) <= chirpRetrySentenceBytes) return segment;
    const pieces = [];
    let line = '';
    for (const clause of sentence.split(/(?<=[、，,;；:：])/u)) {
      const tokens = size(clause) <= chirpRetrySentenceBytes
        ? [clause]
        : Array.from(words.segment(clause), ({ segment: word }) => word);
      for (const token of tokens) {
        for (const piece of splitLongSentence(token, chirpRetrySentenceBytes - size(stop))) {
          if (line && size(line + piece) + size(stop) > chirpRetrySentenceBytes) {
            pieces.push(line.trim());
            line = '';
          }
          line += piece;
        }
      }
    }
    pieces.push(line.trim());
    return pieces.filter(Boolean).map((piece, index, all) => {
      if (index === all.length - 1 || /[.!?。！？]$/u.test(piece)) return piece;
      return piece.replace(/[、，,;；:：]+$/u, '') + stop;
    }).join(' ') + segment.slice(sentence.length);
  }).join('');
}

async function googleToken(env) {
  const credentials = env.GOOGLE_SERVICE_ACCOUNT;
  if (!credentials) throw new RequestError(503, 'Google Text-to-Speech is not configured.');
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
  if (!response.ok) throw new RequestError(502, 'Google Text-to-Speech authentication failed. Retry.');
  const { access_token: value, expires_in: seconds } = await response.json();
  if (!value) throw new RequestError(502, 'Google Text-to-Speech authentication failed. Retry.');
  cachedToken = { credentials, value, expires: Date.now() + (seconds - 60) * 1_000 };
  return value;
}

function googleErrorReason(message) {
  if (/sentences that are too long/i.test(message)) return 'sentence-too-long';
  if (/bytes|payload size/i.test(message)) return 'input-size';
  if (/quota|rate limit/i.test(message)) return 'quota';
  if (/voice/i.test(message)) return 'voice';
  return 'unclassified';
}

export function createSynthesizer(env, getToken = googleToken) {
  return async function synthesize(text, language, settings) {
    const token = await getToken(env);
    const requestAudio = (input, voice = settings.voice, speakingRate = settings.speakingRate) => fetch(synthesizeUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        ...(env.GOOGLE_CLOUD_PROJECT && { 'x-goog-user-project': env.GOOGLE_CLOUD_PROJECT }),
      },
      body: JSON.stringify({
        input: { text: input },
        voice: { languageCode: language, name: voice },
        audioConfig: { audioEncoding: settings.encoding, speakingRate },
      }),
      signal: AbortSignal.timeout(25_000),
    });
    const attemptAudio = async (input, attempt, voice = settings.voice, speakingRate) => {
      const response = await requestAudio(input, voice, speakingRate);
      const data = await response.json().catch(() => null);
      if (!response.ok) {
        const error = data?.error;
        const sentences = new Intl.Segmenter(language, { granularity: 'sentence' });
        let longestSentenceBytes = 0;
        for (const { segment } of sentences.segment(input)) {
          longestSentenceBytes = Math.max(longestSentenceBytes, encoder.encode(segment.trim()).length);
        }
        // Provider error messages can include narration text. Log only classified fields.
        console.warn('Google Text-to-Speech rejected audio request', {
          status: response.status,
          googleStatus: googleErrorStatuses.has(error?.status) ? error.status : undefined,
          reason: googleErrorReason(error?.message ?? ''),
          attempt,
          voice,
          inputBytes: encoder.encode(input).length,
          longestSentenceBytes,
        });
      }
      return { response, data };
    };
    let { response, data } = await attemptAudio(text, 'original');
    if (settings.model === 'chirp3-hd' && response.status === 400
      && googleErrorReason(data?.error?.message ?? '') === 'sentence-too-long') {
      const adjusted = shortenChirpSentences(text, language);
      if (adjusted !== text && encoder.encode(adjusted).length <= googleTtsByteLimit) {
        ({ response, data } = await attemptAudio(adjusted, 'shorter-sentences'));
      }
      if (response.status === 400 && waveNetFallback[language]) {
        const voice = waveNetFallback[language];
        console.info('Falling back to WaveNet after Chirp rejected sentence length', { voice });
        ({ response, data } = await attemptAudio(text, 'wavenet-fallback', voice, 1));
      }
    }
    if (response.status === 401 && cachedToken?.value === token) cachedToken = undefined;
    if (!response.ok) {
      throw new RequestError(502, 'Google Text-to-Speech could not generate audio. Retry.');
    }
    const audioContent = data?.audioContent;
    if (!audioContent) throw new RequestError(502, 'Google Text-to-Speech returned no audio. Retry.');
    const bytes = Uint8Array.from(atob(audioContent), character => character.charCodeAt(0));
    return { bytes, mediaType: 'audio/mpeg' };
  };
}
