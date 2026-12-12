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
| direct | 79,789.5 ms | 4,744.3 ms | 142 | 292 | yes | 0 |
| worker | 13,184.3 ms | 395.6 ms | 113 | 292 | yes | 0 |
| direct, slow first answer | 83,518.7 ms | 4,885.7 ms | 153 | 292 | yes | 0 |
| worker, slow first answer | 14,924.5 ms | 406.9 ms | 123 | 292 | yes | 0 |

Both paths returned `complete: true` and zero transfers, the same answer as the recording. The slow-answer pair shows
that the worker's idle bound is per chunk: buffering the response on the page would have hit the 1 s bound.

The worker still exceeds #632's 200 ms queue-lateness ceiling in this run (395.6 ms) even though no long task over
200 ms was reported. The remaining gap is on the page side, where 292 real fetches and the SDK's progress/checkpoint
messages run; it needs another pass before this evidence can be called #632 acceptance. The direct path blocks the page
for the whole read, so its queued task does not run until the read returns.

