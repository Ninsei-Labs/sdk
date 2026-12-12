# Recovery worker acceptance

`tools/check-recovery-worker-browser.mjs` is the recorded browser run for the worker path. It is not part of the
default Node battery because it needs a Chromium binary; Playwright is not an SDK dependency.

```sh
PLAYWRIGHT_MODULE=playwright CHROME_BIN=/path/to/chrome \
  node tools/check-recovery-worker-browser.mjs
```

The harness serves the 151-block recording in `tools/fixtures/recovery-scan-151.json.gz`, bundles the direct and
worker reads from `src/`, and runs both on one page under `Emulation.setCPUThrottlingRate` 6x. The page queues a task
every 100 ms, records its lateness and observes long tasks. A second pair makes the first `get_info` answer arrive in
eight chunks over 2 s with a 1 s idle bound; both paths must still complete.

## Recorded run, 12 December 2026

Chromium 159.0.8154.6, headless, 6x CPU throttle, same page fetch and fixture for both paths.

| Path | Elapsed | Queue lateness max | Ticks | Requests | Complete | Long tasks > 200 ms |
|---|---:|---:|---:|---:|---|---:|
| direct | 79,202.3 ms | 4,594.6 ms | 142 | 292 | yes | 0 |
| worker | 11,535.0 ms | 370.3 ms | 87 | 292 | yes | 0 |
| worker + prewarm | 12,535.4 ms | 399.6 ms | 96 | 292 | yes | 0 |
| direct, slow first answer | 90,745.0 ms | 5,470.4 ms | 162 | 292 | yes | 0 |
| worker, slow first answer | 14,724.6 ms | 368.4 ms | 111 | 292 | yes | 0 |
| worker + prewarm, slow first answer | 13,589.5 ms | 373.7 ms | 102 | 292 | yes | 0 |

Prewarm does not lower the queue maximum in this harness, but it is kept as an explicit option for a recovery screen
that wants to pay the worker start while the connection is slow. It is not part of #632 acceptance.

Both paths returned `complete: true` and zero transfers, the same answer as the recording. The slow-answer pair shows
that the worker's idle bound is per chunk: buffering the response on the page would have hit the 1 s bound.

The worker still exceeds #632's 200 ms queue-lateness ceiling in this run (370.3 ms) even though no long task over
200 ms was reported. The gap is at the worker start; the page-side fetch and progress work was removed for the
default path (the worker uses its own fetch and sends no progress when the caller passed no callback). It needs one
more pass before this evidence can be called #632 acceptance. The direct path blocks the page for the whole read, so
its queued task does not run until the read returns.

