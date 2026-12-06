import { bindings, defineConfig, triggers } from 'cf/config';

export default defineConfig({
  worker: {
    name: 'reader-by-ear',
    entrypoint: './src/worker.js',
    compatibilityDate: '2026-12-02',
    compatibilityFlags: ['nodejs_compat'],
    workersDev: true,
    previewUrls: false,
    assets: { runWorkerFirst: true },
    env: {
      ASSETS: bindings.assets(),
      AUDIO: bindings.r2({ name: 'reader-by-ear-audio' }),
      AI: bindings.ai(),
    },
    observability: { enabled: true, traces: { enabled: true } },
    triggers: [triggers.scheduled({ schedule: '0 18 * * *' })],
  },
});
