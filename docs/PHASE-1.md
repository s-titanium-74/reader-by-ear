# Phase 1 TTS comparison

On December 2, 2026 (JST), OpenRouter returned MP3 audio for all 36 synthesis requests. Eleven v4 Turbo led the original listening comparison. After the WaveNet follow-up, the Phase 2 recommendation is to start with WaveNet for Japanese and English. [Issue #3](https://github.com/s-titanium-74/reader-by-ear/issues/3)

## Candidates

| OpenRouter model | Japanese voice | English voice | Routed provider | Published limit | USD per million characters |
| --- | --- | --- | --- | --- | ---: |
| `hexgrad/kokoro-82m` | `jf_alpha` | `af_alloy` | `deepinfra/us` | 4K context | $0.99 |
| `qwen/qwen3-tts-1.7b` | `ono_anna` | `ryan` | `together` | 4K context | $20.00 |
| `elevenlabs/eleven-v4-turbo` | `george` | `george` | `elevenlabs` | 10,000 characters per request | $40.00 |

The prices and limits above come from the OpenRouter listings checked on December 2, 2026 (JST). The 4K values are context sizes. Check provider-specific input caps before configuring the Phase 2 chunker. All configured voices returned MP3 audio through their listed routes. Eleven v4 Turbo uses the same multilingual preset for both languages. [OpenRouter Kokoro](https://openrouter.ai/hexgrad/kokoro-82m) · [Kokoro voice list](https://huggingface.co/hexgrad/Kokoro-82M/blob/main/VOICES.md) · [OpenRouter Qwen3](https://openrouter.ai/qwen/qwen3-tts-1.7b) · [Together voice list](https://www.together.ai/blog/qwen3-tts) · [OpenRouter Eleven v4 Turbo](https://openrouter.ai/elevenlabs/eleven-v4-turbo) · [ElevenLabs language support](https://elevenlabs.io/docs/overview/models)

## Listening and timing

1. Check availability, voice IDs, formats, and pricing for each candidate. OpenRouter exposes model parameters at `GET /api/v1/audio/speech/models/{author}/{slug}`. Use an OpenRouter key supplied through `OPENROUTER_API_KEY`. Run from the repository root with Python 3, using a new output directory:

   ```sh
   python3 scripts/benchmark_tts.py /tmp/reader-by-ear-tts
   ```

2. The script sends the same four original passages to all three candidates at the provider's default speed and repeats each request three times in series. The Japanese and English samples have their own presets. Each mixed passage uses the preset of its main language. The script records the time from each request's start to the first audio byte and to the end of the response. `timings.json` contains both medians per model and sample, failed repetition counts, and individual attempts, including retries and generation IDs when available. It retries a timeout, connection error, HTTP 429, or HTTP 5xx once and stops on HTTP 401, 402, or 403. [OpenRouter TTS guide](https://openrouter.ai/docs/guides/overview/multimodal/tts)
3. Open `listening.csv` and play the listed MP3s in order on the same device at the same volume. This file identifies each model only by a letter randomized separately for each passage. Start with the first successful take for each model and passage. Mark skipped or misread words, especially names, dates, decimals, abbreviations, and the embedded foreign-language terms. Score intelligibility from 1 (hard to understand) to 5 (clear on first listen) and naturalness from 1 (unnatural phrasing) to 5 (fluent delivery). Review `timings.json` after scoring to reveal the models and combine the results.

At the listed rates, the 36 planned requests cost at most **$0.147** with the 200-character cap per passage. The same estimate rises to **$0.293** if every request is charged twice due to retries. Generated audio and raw reports stay in the local output directory.

## Generation results

All models completed 12 of 12 requests on the first attempt. Each cell shows the median time to first audio byte and median time to receive the full MP3, in milliseconds. Each passage median uses three runs. The overall row uses all 12 requests for each model.

| Passage | Kokoro 82M | Qwen3 TTS 1.7B | Eleven v4 Turbo |
| --- | ---: | ---: | ---: |
| Japanese | 764.4 / 1,050.3 | 1,465.0 / 1,475.2 | 1,756.4 / 1,934.9 |
| English | 651.6 / 930.9 | 1,347.0 / 1,356.0 | 1,725.5 / 1,812.3 |
| Japanese-led mixed | 622.6 / 898.2 | 1,423.2 / 1,431.1 | 1,707.4 / 1,851.2 |
| English-led mixed | 860.3 / 1,290.7 | 1,298.7 / 1,306.4 | 1,866.4 / 1,995.2 |
| All requests | 730.1 / 1,022.0 | 1,357.6 / 1,366.5 | 1,771.2 / 1,893.1 |

Kokoro had the shortest median time for both measures on all four passages. On the English-led mixed passage, Qwen3 finished within 16 ms of Kokoro despite taking 438 ms longer to return the first byte. These measurements cover short passages and the benchmark's network connection.

### WaveNet follow-up

Google Cloud Text-to-Speech generated MP3s with `ja-JP-Wavenet-C` for the same Japanese and Japanese-led mixed passages. All six requests succeeded on the first attempt. Median time to receive the full response was **827.1 ms** for Japanese and **1,017.9 ms** for Japanese-led mixed. The synchronous API returns audio in a JSON response, so the benchmark recorded total time only. The owner responded positively to the samples. A second comparison generated the same Japanese passages with `ja-JP-Wavenet-B` and both English passages with `en-US-Wavenet-D` and `en-US-Wavenet-F`. Listening feedback on these new voices is pending. [Google Cloud synthesis API](https://docs.cloud.google.com/text-to-speech/docs/reference/rest/v1/text/synthesize) · [WaveNet voice catalog](https://docs.cloud.google.com/text-to-speech/docs/list-voices-and-types)

## Cost estimate

The Inbox scan found a median body length of 2,793 characters and a P90 of 17,607 characters. Add an assumed 300 characters for title and summary, giving 3,093 and 17,907 billable characters per article. Each monthly column assumes 100 played articles plus either 0 or 25 unused articles that were fully pre-generated. Each scenario applies its article length to the entire month. The estimate covers synthesis at public list prices and assumes one generation per article part. [Issue #2 Inbox scan](https://github.com/s-titanium-74/reader-by-ear/issues/2#issuecomment-7337712109)

Article cost is `(body + title + summary) × USD per million characters ÷ 1,000,000`. Monthly cost is the unrounded article cost multiplied by `100 + unused articles`.

| Model | Body-length case | USD per article | USD/month, 0 unused | USD/month, 25 unused |
| --- | --- | ---: | ---: | ---: |
| Kokoro 82M | Median | $0.00306 | $0.31 | $0.38 |
| Kokoro 82M | P90 | $0.01773 | $1.77 | $2.22 |
| Qwen3 TTS 1.7B | Median | $0.06186 | $6.19 | $7.73 |
| Qwen3 TTS 1.7B | P90 | $0.35814 | $35.81 | $44.77 |
| Eleven v4 Turbo | Median | $0.12372 | $12.37 | $15.46 |
| Eleven v4 Turbo | P90 | $0.71628 | $71.63 | $89.54 |

Google Cloud's WaveNet pricing table lists 4 million free characters per month and $4 per million above that. At 100 median-length articles, usage is 309,300 characters, or 386,625 with 25 unused pre-generated articles. Both scenarios fit within the listed free allowance. [Google Cloud pricing](https://cloud.google.com/text-to-speech/pricing)

## Phase 2 decision

Start with Google Cloud WaveNet at standard speed and in MP3. Use `ja-JP-Wavenet-C` for Japanese, based on the owner's listening feedback, and `en-US-Wavenet-D` as the provisional English voice. Choose the voice from the article's main language and use it for the title, summary, and body. Split each synthesis input at sentence boundaries within Google's 5,000-byte limit, measured in UTF-8. The benchmark's `--wavenet` mode defaults to these two voices for all four passages. [Google Cloud content limits](https://docs.cloud.google.com/text-to-speech/quotas#content)

Keep Eleven v4 Turbo with `george` as a configurable fallback candidate based on the initial listening comparison. Its published limit is 10,000 characters per request. Its median generation time was 1.89 seconds across the short passages. Kokoro's Japanese quality concern makes it a lower priority for the bilingual configuration.

Phase 2 will use `synthesize(text, language, voiceSettings)` to return audio bytes and a media type. Set WaveNet voices independently in the server configuration with `TTS_VOICE_JA` and `TTS_VOICE_EN`. The benchmark's `--wavenet` mode accepts the same environment variables. Cache audio by synthesis settings as well as article part so a voice change takes effect when the episode is next loaded. [Phase 2 issue](https://github.com/s-titanium-74/reader-by-ear/issues/4)
