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

## The two measurements

The evidence is deliberately two separate numbers:

1. **Main-thread work.** A CDP trace of a worker pass found no task above 200 ms; the largest `CrRendererMain`
   tasks were 19.4 ms, 19.0 ms and 14.5 ms. This is the measurement that answers whether the SDK blocks the page.
2. **Queued-timer lateness.** A task queued every 100 ms was up to 370.3 ms late in the latest run (326.5 ms in the
   traced pass). That is a user-visible timer result, but it is not a blocked SDK task: the trace shows the
   scheduler, not a long task, produced the gap. It must be read together with the first number, not instead of it.

## Recorded run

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

## Concurrent reads

The same harness can start 2, 3 or 4 reads at once. Each read uses its own worker; no pool is involved.

| Reads | Elapsed | Queue max | Requests | Complete |
|---:|---:|---:|---:|---|
| 2 | 10,673.7 ms | 333.1 ms | 584 | yes |
| 3 | 11,635.8 ms | 376.4 ms | 876 | yes |
| 4 | 11,778.2 ms | 376.8 ms | 1,168 | yes |

One read in the same run took 9,908.9 ms. Four independent reads therefore complete in about 1.2x the time of one,
with the same per-read answer and request count. A single persistent worker would serialize those reads; a pool
would have to beat this already-flat scaling to be worth its coordination cost.

## Main-thread trace

`PROFILE=1` adds a CDP trace to the worker pass and prints the longest `CrRendererMain` tasks. In that pass the
largest tasks were 19.4 ms, 19.0 ms and 14.5 ms (`RunTask`), with `HandlePostMessage` at 6.4 ms and
`worker.onmessage` at 5.4 ms; no main-thread task reached 200 ms. The queue lateness of 326.5 ms in that same pass is
therefore timer scheduling under the 6x throttle and headless Chromium, not a blocked SDK task. This is why the
queue number cannot be used alone as #632 acceptance without naming what is being measured.


