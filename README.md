# reader-by-ear

Triage your Readwise Reader Inbox by ear.

reader-by-ear is a personal web player that reads an article's title and spoken summary from your Readwise Reader Inbox. It archives the article when the summary finishes. While you listen, you can send the article to **Later**, archive it manually, or pause and **Open in Reader**.

See the [summary benchmark and playback checks](docs/SUMMARIES.md) and the [setup guide](docs/PHASE-2.md).

The [Phase 0 test guide](docs/PHASE-0.md) covers playback on Android with the screen locked.

## Goals

- Clear your Reader Inbox hands-free, for example while doing chores.
- Keep playback going across articles, even with the screen off.
- Resume exactly where you stopped.

## Scope of the first version

- Readwise Reader only. The player reads RSS articles and newsletters with a generated or Reader summary. Articles without a summary stay in the Inbox.
- Text-to-speech defaults to Google Cloud Chirp 3: HD. Playback settings offer separate Japanese and English voices and let you choose the summary language.
- Audio is stored in private object storage and played in a mobile web player.

Support for other sources is intentionally out of scope. If you want that, reuse the code in a separate project.

## License

MIT
