# Phase 0b — Reader Inbox data

On December 2, 2026 (JST), the Reader Inbox contained 160 items. Every item had a nonblank Reader summary and a retrievable text body. Body length ranged up to 258,969 characters, with a median of 2,793 and a 90th percentile of 17,607. [Issue #2](https://github.com/s-titanium-74/reader-by-ear/issues/2)

## Results

| Inbox category | Items |
| --- | ---: |
| RSS | 126 |
| Newsletter or email | 19 |
| Article | 13 |
| EPUB | 2 |
| **Total** | **160** |

| Measure | Result |
| --- | ---: |
| Missing, empty, or whitespace-only summary | 0 of 160 (0%) |
| Nonempty body from Reader HTML | 160 |
| Nonempty body from Markdown fallback | 0 |
| Empty body after extraction | 0 |
| Body retrieval failed after retry | 0 |
| Median body length | 2,793 characters |
| 90th percentile body length | 17,607 characters |
| Maximum body length | 258,969 characters |
| Bodies of at least 10,000 characters | 24 of 160 (15%) |

## Method

- Followed the `location=new` cursor through all 14 pages of the connected Reader API. Counted each document ID once. The 160 unique items matched the total reported on the first page. The category and body outcome counts each sum to 160.
- Treated an unset summary or one that was empty after trimming whitespace as missing. Used all Inbox items as the denominator.
- Extracted text from Reader's stored HTML, preserving headings, paragraphs, and link labels. Removed markup, link targets, scripts, and styles. Collapsed runs of whitespace to single spaces and counted Unicode code points. An empty HTML result would trigger a Markdown fallback.
- Computed body statistics over the nonempty extracted texts. P90 is the 144th length in ascending order (`ceil(0.9 × 160)`). The measurements cover the bodies stored in Reader at the time of the scan, including any boilerplate that Reader retains in the body.

## Implications for TTS

- For the Phase 1 comparison, use roughly 2,800 body characters as a typical case and 17,600 as a long case. Include title and summary input when estimating episode cost, add the assumed article volume and unused pre-generated audio when projecting monthly cost, and use each model's billing unit. The P90 body is 6.3 times the median, so show how longer articles change the estimate. [Issue #3](https://github.com/s-titanium-74/reader-by-ear/issues/3)
- In Phase 2, split bodies at sentence boundaries against the configured model's input limit. Include a case where a single sentence exceeds the limit and needs a further split, and use a body near 259,000 characters to exercise multi-chunk playback. Keep the no-summary playback case in verification even though this Inbox scan observed zero missing summaries. [Issue #4](https://github.com/s-titanium-74/reader-by-ear/issues/4)
