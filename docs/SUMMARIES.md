# Spoken summaries

The player reads the title and spoken summary, then advances after Reader confirms the article was archived. **Open in Reader** pauses at the current position and opens the same document in a new tab. Resume playback to finish the article, or use **Later** or **Skip and archive**.

The Worker defaults to the Chirp 3: HD Charon voice in English and Japanese. In **Playback settings**, choose the voice for each language and whether to generate the summary in the article's language, Japanese, or English. **Save for next article** applies the choices starting with the next article and remembers them in the browser. The title is read in the article's language.

The Worker sends the title and extracted text to GPT-6 Luna through OpenRouter when the OpenRouter secret is configured. It caches successful summaries in R2. If generation fails, the player reads Reader's existing summary in the language it was written in. When neither summary is available, the player leaves the article in Reader's Inbox and proceeds to the next item. Audio preparation and prefetch cover the current title and summary and up to one upcoming article.

The prompt aims to keep short articles and simple updates under about 60 seconds, with no minimum, and targets 75–135 seconds for articles with more substance. For detailed articles, it asks for evidence and the conditions or trade-offs that affect the main point. These ranges guide generation at normal playback speed. Changing the prompt refreshes generated summaries when articles are next prepared.

## Configuration and benchmark

- `OPENROUTER_API_KEY` is a Worker secret. With this secret, the default summary model is `openai/gpt-6-luna`. Without it, the default is `@cf/openai/gpt-oss-120b` through Workers AI.
- `SUMMARY_MODEL` overrides the default. Use `openai/gpt-6-luna` for OpenRouter or a Workers AI model ID such as `@cf/openai/gpt-oss-120b`. Changing models generates a fresh summary the next time an article is prepared.
- `SUMMARY_TIMEOUT_MS` limits how long the Worker waits for a generation. The default is 15,000 ms.
- `TTS_VOICE_JA` and `TTS_VOICE_EN` can override the server's default voices. A Chirp voice selected in the player takes precedence for its language.
- Use `node scripts/benchmark_summary.js articles.json output-directory` from the repository root with an authenticated `cf` profile and the existing WaveNet service account, or an authenticated `gcloud` session with `GOOGLE_CLOUD_PROJECT` set. The input is a JSON array of Reader document records with a unique lowercase `label`, `title`, `html_content`, and optional `url` and `summary`. The output directory contains the two model summaries and Reader baseline, timing and usage data in `report.json`, and WaveNet MP3s. Keep the input and output outside the repository.

Performance and costs are estimates for these articles. Workers AI allocates 10,000 Neurons per day to the account. Include uncached prefetches, retries, and other Workers AI traffic when projecting daily usage. [Workers AI pricing](https://developers.cloudflare.com/workers-ai/platform/pricing/)

## December 3, 2026 benchmark

Both models received the same four Reader articles and the original prompt, which aimed for 45–90 seconds. Each article's versions and baseline used the same WaveNet voice. The final run recorded one generation per model and article. Times include the CLI round trip. Audio durations cover the summary by itself.

| Reader article | Model | Input / output tokens | Generation | Audio | Neurons | Equivalent inference cost |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| Risky Bulletin on Windows security tooling | 20b | 5,289 / 193 | 3.1 s | 52.3 s | 101.4 | $0.0011 |
| Risky Bulletin on Windows security tooling | 120b | 5,283 / 318 | 7.2 s | 77.6 s | 189.8 | $0.0021 |
| AWS Lambda Web Functions release coverage | 20b | 2,682 / 276 | 2.7 s | 61.1 s | 56.3 | $0.0006 |
| AWS Lambda Web Functions release coverage | 120b | 2,676 / 485 | 7.8 s | 106.3 s | 118.2 | $0.0013 |
| Newborn-care guide in Japanese | 20b | 8,168 / 304 | 3.7 s | 54.5 s | 156.8 | $0.0017 |
| Newborn-care guide in Japanese | 120b | 8,162 / 396 | 8.9 s | 76.3 s | 286.7 | $0.0032 |
| Long Risky Bulletin on a maritime incident | 20b | 5,806 / 232 | 20.8 s | 54.7 s | 111.9 | $0.0012 |
| Long Risky Bulletin on a maritime incident | 120b | 5,800 / 273 | 4.6 s | 67.8 s | 203.2 | $0.0022 |

The 120b is the provisional default based on source-text review and timing. On the Windows story it preserved September 2024 as the start of development and made the unresolved comparison explicit. The lighter model called that date the launch date. On the AWS release, 120b included the concurrency, billing, and failover limits. It also included secondary coverage and ran past the 90-second target. Both models preserved the suspected source of the maritime incident in the final run. The 20b exceeded the player's 15-second budget on that article and would have fallen back to the Reader summary. The Reader baselines ran 20–24 seconds and were thinner on constraints and context.

The 120b consumed 118–287 Neurons per article, equivalent to about 34–84 new summaries per day at those rates if the account has its whole daily allocation available. For example, a session with 20 new articles plus one unused prefetch would use up to about 6,021 Neurons at the highest rate observed here. Actual peak-day traffic and longer inputs can change that result.

The MP3s are ready for listening review. The model selection above comes from comparing the written summaries against the sources. Android lock-screen behavior still needs a device pass.

## Playback verification

- On Android, start playback and lock the screen before the summary ends. Confirm that Reader archives the article and the next audio starts. Put two articles with neither summary between playable articles and confirm that they remain in Inbox while playback continues.
- Open the current article in Reader during playback. Confirm that the player pauses, opens the same document, and retains its position. Resume and listen through the end to confirm the normal archive behavior.
- Simulate an Archive failure and confirm the current article and retry remain available. Use an uncached long article and one with legacy body audio to confirm zero body TTS calls during preparation, prefetch, playback, and the Reader handoff.
