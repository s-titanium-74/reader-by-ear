# Phase 0 playback test

Use the private Sites URL in a regular tab. Sign in with the account that owns the Site when prompted. For desktop checks, run `python3 -m http.server 8000 --bind 127.0.0.1 --directory dist` from the repository and open `http://127.0.0.1:8000/`.

## Test on Android

Run the checks separately in Firefox and Chrome. Start with **Restart test** and note the device model, Android version, and full browser version.

1. Start playback and lock the screen before the first tone ends. Keep the screen locked until the full sequence finishes. From the start of playback, listen for changes around 0:12, 0:24, 0:46, and 0:58. The change at 0:46 is the article boundary. The second article has no summary. Playback stops around 1:20. Note any audible gap, unexpected stop, or interaction needed to continue.
2. Restart and start playback again. Check the article and part labels in the lock-screen media controls. Pause, resume, and try **Next** while still on the first article. Next should start the second article at its title. Record any control that does not appear separately from controls that appear but fail.
3. Pause during a body part and note the elapsed time. Wait a few seconds, then press Play. Check that playback resumes in the same article and part within one second of the paused position.
4. While a body part is playing, note the elapsed time as you close the tab. Reopen the same URL in the same browser, check the restored article, part, and elapsed time, and press Play. The expected difference is one second or less. If necessary, repeat with a screen recording to identify the time just before closing.

## Record results

Use one row for each browser in [Issue #1](https://github.com/s-titanium-74/reader-by-ear/issues/1). For a failure, include the step, article and part, and what happened. Record the duration of any audible gaps if you can estimate it.

| Device / Android | Browser version | Locked part transitions | Locked article transition | Lock-screen labels / play / pause / next | Resume after pause | Resume after closing | Notes |
| --- | --- | --- | --- | --- | --- | --- | --- |
| | Firefox | | | | | | |
| | Chrome | | | | | | |

Continue with the web player if both browsers pass locked automatic transitions and both resume checks. If either browser fails one of those checks, evaluate a PWA or native wrapper before the next feature. A missing lock-screen Next button is recorded as a control limitation.
