# Reader Inbox player

The Worker serves the player, reads the Inbox, and streams MP3 from private R2. The web player remembers its last position in the same browser. The existing static Phase 0 fixture is still in `dist/`.

## Set up the Worker

1. Use Node.js 24.22 or later in the Node 24 line, then run `npm ci`, `npm test`, and `npm run build`.
2. In the target Cloudflare account, create the R2 bucket `reader-by-ear-audio`. Leave both the public development URL and public custom domains disabled. Deploy with `npm run deploy` after signing in to the Cloudflare CLI. The Worker denies requests until its Access configuration is in place.
3. Enable Cloudflare Access on the Worker's deployment hostname. Use one Allow policy for the owner's exact email address and use that account's configured login method. Apply the policy to the whole hostname. Preview URLs are disabled in the Worker configuration.
4. In Worker **Settings → Variables and Secrets**, enter the following values. Use Secrets for `READWISE_TOKEN` and `GOOGLE_SERVICE_ACCOUNT`. The Google project needs the Text-to-Speech API and billing enabled, and the service account needs permission to use the selected project for synthesis.

| Variable | Value |
| --- | --- |
| `ACCESS_TEAM_DOMAIN` | Access issuer, for example `https://example.cloudflareaccess.com` with no trailing slash |
| `ACCESS_AUD` | The Access application's audience tag |
| `ACCESS_OWNER_EMAIL` | The same email address as in the Access Allow policy |
| `READWISE_TOKEN` | Readwise access token |
| `GOOGLE_SERVICE_ACCOUNT` | Google service-account credential JSON |
| `GOOGLE_CLOUD_PROJECT` | Google Cloud project ID used for text-to-speech billing |
| `TTS_VOICE_JA` | Optional, defaults to `ja-JP-Chirp3-HD-Charon` |
| `TTS_VOICE_EN` | Optional, defaults to `en-US-Chirp3-HD-Charon` |
| `AUDIO_RETENTION_DAYS` | Optional positive integer, defaults to `30` |
| `OPENROUTER_API_KEY` | Optional Secret. Enables GPT-6 Luna for summaries by default. |

The audio cache cleanup runs daily at 18:00 UTC. Retention starts at the first successful scan that finds an article outside the Inbox. Returning to the Inbox clears the timer. The Worker logs counts and sample R2 keys for legacy files whose article ownership it cannot verify.

## Verify the deployment

- In a signed-out window, confirm that the player, `/api/inbox`, and a saved audio URL require sign-in. Confirm that an email outside the Allow policy cannot enter. With the owner's account, confirm that all three load.
- On Android Chrome and Firefox, start with the oldest Inbox article. Lock the screen before a part ends and listen through the change to the next article. Record the browser and OS versions. Test one article with a summary and one without. If the live Inbox has no blank summaries, use a fixture for that case.
- Pause inside the second or later chunk of a long body, note the time, and confirm it resumes within one second. Repeat after stopping playback from the system media controls and after closing and reopening the tab. Confirm the article stays in the Inbox.
- With an article that has a summary, use **Jump to full text** from the title or summary. Confirm the same article starts the body and stays in the Inbox. With a blank summary, confirm the button is disabled.
- Try Previous, Next, and a title in the playback queue both while playing and while paused. Confirm each action moves to the chosen article, preserves the playback state, and leaves the previous article in the Inbox. Repeat Previous and Next with the system media controls.
- Use **Later** and **Archive** on articles you intend to move. Confirm each appears in the corresponding Reader location, leaves the queue, and selects the next article with the same playback state.
- Test all four combinations of **Autoplay next article** and **Auto-archive finished articles**. Both default to off and keep their own setting after reload. When an article finishes, each setting controls only its named action. Playback stops if the queue has no next article.
- Reload and replay a finished article from listening history after it leaves the Inbox. Confirm Reader keeps its current location. Confirm expired audio disappears from history after cleanup and after attempting to replay an expired entry from an already open list.
- Open an article with a publication date and source, then switch to one with missing metadata. Confirm the line above the title updates or clears. An article with only one available field shows that field without a separator.
- Verify that the same owner can connect to [MCP](MCP.md) and retrieve current and recently finished articles. Once cache cleanup removes audio, verify that its article ID is unavailable for both narration and original text.
- While playing an article, interrupt the connection and try **Later**. Confirm the player shows an error and keeps the same article and position. Reconnect, press **Retry**, and confirm it moves the article and advances.
- Play the same article twice and confirm the audio is reused. After changing the voice, reload the player and confirm it uses a fresh URL and generates audio for the new voice.

When an episode changes after an article or voice edit, its prior audio offsets may no longer match. The player resumes at the beginning of the last known part if that part still exists.
