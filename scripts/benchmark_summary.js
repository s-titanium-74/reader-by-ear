import { execFile } from 'node:child_process';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { promisify } from 'node:util';
import { readerBody } from '../src/reader.js';
import { generateSummary, summaryInstructions, summaryModels } from '../src/summary.js';
import { createSynthesizer, detectLanguage, voiceSettings } from '../src/tts.js';

const execute = promisify(execFile);
const neuronRates = [[18_182, 27_273], [31_818, 68_182]];
const [input, output] = process.argv.slice(2);
if (!input || !output) {
  console.error('Usage: node scripts/benchmark_summary.js articles.json output-directory');
  process.exit(1);
}

const cases = JSON.parse(await readFile(input, 'utf8'));
if (!Array.isArray(cases) || cases.length === 0 || cases.some(article =>
  typeof article.label !== 'string' || !/^[a-z][a-z0-9-]*$/.test(article.label)
  || typeof article.title !== 'string' || !readerBody(article.html_content)
) || new Set(cases.map(article => article.label)).size !== cases.length) {
  throw new Error('Expected articles with unique lowercase labels, titles, and nonempty Reader HTML.');
}
await mkdir(output, { recursive: true, mode: 0o700 });
const requestFile = join(output, '.inference-request.json');
const cli = resolve('node_modules/.bin/cf');
const ai = {
  async run(model, options) {
    await writeFile(requestFile, JSON.stringify(options), { mode: 0o600 });
    const { stdout } = await execute(cli, ['ai', 'run', model, '--body', '@' + requestFile, '--quiet'], {
      timeout: 90_000,
      maxBuffer: 1024 * 1024,
    });
    const response = JSON.parse(stdout);
    return response.result ?? response;
  },
};
async function getGoogleToken() {
  const { stdout } = await execute('gcloud', ['auth', 'print-access-token', '--quiet'], { timeout: 30_000 });
  return stdout.trim();
}

const useGcloud = !process.env.GOOGLE_SERVICE_ACCOUNT;
if (useGcloud && !process.env.GOOGLE_CLOUD_PROJECT) {
  throw new Error('Set GOOGLE_CLOUD_PROJECT when using the active gcloud account for WaveNet.');
}
const synthesize = createSynthesizer(process.env, useGcloud ? getGoogleToken : undefined);
const baselineVoices = {
  TTS_VOICE_JA: process.env.TTS_VOICE_JA || 'ja-JP-Wavenet-C',
  TTS_VOICE_EN: process.env.TTS_VOICE_EN || 'en-US-Wavenet-D',
};
const report = { date: new Date().toISOString(), instructions: summaryInstructions, articles: [] };

async function render(row, article, text, settings) {
  const file = join(output, `${article.label}-${row.label}.mp3`);
  try {
    const { bytes } = await synthesize(text, settings.language, settings);
    await writeFile(file, bytes, { mode: 0o600 });
    row.audio = file;
  } catch (error) {
    row.audioError = error.message;
    return;
  }
  try {
    const { stdout } = await execute('ffprobe', [
      '-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file,
    ]);
    row.audioSeconds = Number(stdout.trim());
  } catch {
    // WaveNet's 24 kHz, 64 kbps MPEG-2 Layer III output has 192-byte, 24 ms frames.
    const bytes = await readFile(file);
    if (bytes.length % 192 !== 0) return;
    for (let offset = 0; offset < bytes.length; offset += 192) {
      if (bytes[offset] !== 0xff || bytes[offset + 1] !== 0xf3 || bytes[offset + 2] !== 0x84) return;
    }
    row.audioSeconds = bytes.length / 192 * 0.024;
  }
}

try {
  for (const sample of cases) {
    const article = { ...sample, body: readerBody(sample.html_content) };
    const settings = voiceSettings(detectLanguage(article.body), baselineVoices);
    const entry = {
      label: article.label, title: article.title, readerUrl: article.url,
      sourceCharacters: Array.from(article.body).length, voice: settings.voice, versions: [],
    };
    report.articles.push(entry);
    const existing = article.summary?.trim();
    if (existing) {
      const row = { label: 'reader', summary: existing };
      entry.versions.push(row);
      await render(row, article, existing, settings);
    }
    for (const [index, model] of summaryModels.entries()) {
      const label = model.split('-').at(-1);
      const row = { label, model };
      entry.versions.push(row);
      process.stderr.write(`${article.label}: ${model}\n`);
      const started = performance.now();
      try {
        const result = await generateSummary(ai, model, article, settings.language);
        row.generationMs = Math.round(performance.now() - started);
        row.usage = result.usage;
        if (Number.isFinite(result.usage?.neurons)) {
          row.neurons = result.usage.neurons;
        } else if (Number.isFinite(result.usage?.prompt_tokens) && Number.isFinite(result.usage?.completion_tokens)) {
          const [inputRate, outputRate] = neuronRates[index];
          row.neurons = (inputRate * result.usage.prompt_tokens + outputRate * result.usage.completion_tokens) / 1e6;
        }
        if (Number.isFinite(row.neurons)) {
          row.estimatedUsd = row.neurons * 0.011 / 1_000;
          row.generationsPerFreeDay = row.neurons > 0 ? Math.floor(10_000 / row.neurons) : null;
        }
        if (!result.summary) throw new Error('No valid summary returned in the requested language.');
        Object.assign(row, result.summary);
        await render(row, article, row.summary, settings);
      } catch (error) {
        row.generationMs ??= Math.round(performance.now() - started);
        row.error = error.stderr?.trim() || error.message;
      }
    }
  }
} finally {
  await rm(requestFile, { force: true });
  await writeFile(join(output, 'report.json'), JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
}
if (report.articles.some(article => article.versions.some(row => row.error || row.audioError))) process.exitCode = 1;
