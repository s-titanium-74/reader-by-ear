# reader-by-ear

Triage your Readwise Reader Inbox by ear.

reader-by-ear is a personal web player that reads your Readwise Reader Inbox aloud. Each article is one episode: the title and a short summary, followed by the full text. While you listen, you decide what happens to each article: send it to **Later** or **Archive** it.

The player can move articles to Later or Archive while you listen. See the [setup and verification guide](docs/PHASE-2.md) and the [first-version specification](docs/SPEC.md).

The [Phase 0 test guide](docs/PHASE-0.md) covers playback on Android with the screen locked.

## Goals

- Clear your Reader Inbox hands-free, for example while doing chores.
- Keep playback going across articles, even with the screen off.
- Resume exactly where you stopped.

## Scope of the first version

- Readwise Reader only. Anything in the Inbox is playable, including RSS and newsletters. No tagging or queueing is needed.
- Text-to-speech starts with Google Cloud WaveNet and a configurable voice for each language.
- Audio is stored in private object storage and played in a mobile web player.

Support for other sources is intentionally out of scope. If you want that, reuse the code in a separate project.

## License

MIT
