# Spec (first version)

## 1. Purpose

Listen to the Readwise Reader Inbox and decide, article by article, whether to read it later or get it out of the way.

## 2. Scope

- Source: the Reader Inbox only. RSS and newsletter items count once they are in the Inbox.
- No tagging or queueing for playback.
- Client: a mobile web player.

## 3. Playback

- One article is one episode.
- If the article has a summary: title, then summary, then full text.
- If it has no summary: title, then full text. No summary is read or generated in the first version. A summary is treated as missing when it is empty or whitespace only.
- If the user does nothing, playback moves from the summary to the full text. The user can also jump straight to the full text.
- When an article ends, playback continues with the next article.
- Playback should keep going across articles with the screen off. Whether a web player can do this must be verified on a real device.
- Pausing or closing the screen saves the position, so the same article resumes where it stopped.

## 4. Actions

| Action | Reader state | Playback |
|---|---|---|
| Listen to the end | Inbox -> Archive | Advance to the next article automatically |
| Later | Inbox -> Later | Advance to the next article |
| Skip and archive | Inbox -> Archive | Advance to the next article |
| Jump to full text | Stays in Inbox | Go to the full text of the same article |
| Pause | Stays in Inbox | Save the playback position |

If an article has no summary, "Jump to full text" is disabled or ignored.

## 5. Implementation candidates

- A Cloudflare Worker fetches Inbox articles from the Reader API.
- Text-to-speech starts with Google Cloud WaveNet, behind a single provider-agnostic function that takes text, language, and voice settings and returns audio. The server configures the provider and model, with independent voice settings for Japanese and English. See [Phase 1](PHASE-1.md) for defaults.
- Long texts are split into sentence-sized chunks that fit the model's input limit, then played back-to-back.
- Audio is stored in private R2 and reused for the same article part and synthesis settings. A voice change takes effect the next time the episode is loaded.
- The summary comes from Reader. Each episode is stored as separate title, summary and body audio files, and the player plays them as one episode.
- Playback position is stored as `part:seconds`, for example `body:132`.
- Podcast RSS delivery and headset button integration are optional in the first version.

## 6. Later ideas

- Generate summaries with an LLM for articles that have none.
- Ask an assistant questions about the article currently playing, through a custom MCP server that returns the current article's text. Whether this works from a voice mode must be verified on a real device.
- A public version: each user connects their own Readwise account and can only access their own articles, audio and playback state, with per-user limits on TTS usage (counted by the app itself).

## 7. Open questions

- Can a web player keep playing across articles with the screen locked?
- Which TTS model gives the best Japanese and English quality per cost? Compare a few through OpenRouter on the same articles.
- What share of Inbox articles have an empty summary?
