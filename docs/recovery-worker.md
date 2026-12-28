# Recovery worker acceptance

The binary block batch decoder and its benchmark are documented in
[monero-blocks-parser.md](monero-blocks-parser.md).

`tools/check-recovery-worker-browser.mjs` is the recorded browser run for the worker path. It uses only Node
built-ins and a locally installed Chrome/Chromium through Chrome DevTools Protocol; it is not part of the default
Node battery because it needs a Chromium binary.

```sh
CHROME_BIN=/path/to/chrome node tools/check-recovery-worker-browser.mjs
```

The harness serves the 151-block recording in `tools/fixtures/recovery-scan-151.json.gz`, bundles the direct and
worker reads from `src/`, and runs both on one page under `Emulation.setCPUThrottlingRate` 6x. The page queues a task
every 100 ms, records its lateness and observes long tasks. A second pair makes the first `get_info` answer arrive in
eight chunks over 2 s with a 1 s idle bound; both paths must still complete.

A caller-supplied fetch runs on the page through the worker's fetch bridge. The worker cancels its body reader on
its idle timeout or the caller's abort, and the page keeps the request controller until the read finishes; the
browser suite covers a stalled body, an abort after the first chunk and a slow body that keeps arriving.

## The two measurements

The evidence is deliberately two separate numbers:

1. **Main-thread work.** A CDP trace of a worker pass found no task above 200 ms; the largest `CrRendererMain`
   tasks were 19.4 ms, 19.0 ms and 14.5 ms. This is the measurement that answers whether the SDK blocks the page.
2. **Queued-timer lateness.** A task queued every 100 ms was up to 431.8 ms late in the latest run (326.5 ms in the
   traced pass). That is a user-visible timer result, but it is not a blocked SDK task: the trace shows the
   scheduler, not a long task, produced the gap. It must be read together with the first number, not instead of it.

## Recorded run

Chromium 159.0.8154.6, headless, 6x CPU throttle, same page fetch and fixture for both paths.

| Path | Elapsed | Queue lateness max | Ticks | Requests | Complete | Long tasks > 200 ms |
|---|---:|---:|---:|---:|---|---:|
| direct | 83,308.9 ms | 5,126.2 ms | 149 | 292 | yes | 0 |
| worker | 9,908.9 ms | 431.8 ms | 79 | 292 | yes | 0 |
| worker + prewarm | 10,765.0 ms | 297.1 ms | 86 | 292 | yes | 0 |
| direct, slow first answer | 79,971.1 ms | 4,664.6 ms | 151 | 292 | yes | 0 |
| worker, slow first answer | 11,292.7 ms | 443.8 ms | 86 | 292 | yes | 0 |
| worker + prewarm, slow first answer | 11,510.0 ms | 322.3 ms | 85 | 292 | yes | 0 |

Prewarm's queue number moves from run to run (297.1 ms here, 399.6 ms in an earlier pass against 431.8 and
370.3 ms for the plain worker). It is kept as an explicit option for a recovery screen that wants to pay the
worker start while the connection is slow, not as part of the acceptance target.

Both paths returned `complete: true` and zero transfers, the same answer as the recording. The slow-answer pair shows
that the worker's idle bound is per chunk: buffering the response on the page would have hit the 1 s bound.

The queued-timer number is recorded for information. The acceptance target is the main-thread bound: no task on
the page's thread over 200 ms, which the trace above meets. The worker's queued task can be late under the 6x
headless throttle without a long task. The direct path blocks the page for the whole read, so its queued task does
not run until the read returns.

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

## Browser acceptance suite

`tools/check-browser-suite.mjs` (`pnpm run check:browser-suite`) is the deterministic browser suite that runs on
every PR. It uses a local Chrome/Chromium over CDP and local fixtures; no external node or Playwright is involved.
Each scenario runs twice: the desktop profile and the phone profile (CPU 6x, 240 ms RTT, 1.6 Mbit/s, cache disabled
through `Network.setCacheDisabled`). Chrome CDP applies those settings to the page target; a dedicated worker target
rejects them. The worker scenarios therefore pass the page fetch bridge, so worker RPC runs over the throttled page
network and binary request bodies cross the bridge; the worker's own CPU execution is not throttled by CDP. The suite
covers bundle exports and worker readiness, size budgets, no `monero-ts` or WASM resource on recovery paths, batch
direct/worker/prewarm and `blockRead: "single"` parity, the whole-window witness request, two-operator
`verifyRecovery`, the `readWithdrawalCheck` block-walk fallback, worker progress/checkpoint callbacks, a stalled
body and an abort after the first chunk, a slow body that keeps arriving, page-memory sharing across repeated
worker reads, both page/worker orders with an over-budget pool, six worker reads with an over-budget pool, the
same-node read after a timeout and after an abort compared with a fresh page, overlapping reads on one node with
and without an identical request, a tip that grows between two worker reads, and a partial batch that stays an
incomplete read without a legacy fallback. It prints elapsed time, request count and bytes for each scenario and
profile.

## Main-thread trace

`PROFILE=1` runs only the worker pass. The pure-CDP harness reports long tasks through the page's
`PerformanceObserver` in its JSON output; it does not start a CDP trace. An earlier Playwright pass recorded the
largest `CrRendererMain` tasks as 19.4 ms, 19.0 ms and 14.5 ms (`RunTask`), with `HandlePostMessage` at 6.4 ms and
`worker.onmessage` at 5.4 ms; no main-thread task reached 200 ms. The queue lateness of 326.5 ms in that same pass is
therefore timer scheduling under the 6x throttle and headless Chromium, not a blocked SDK task. This is why the
queue number cannot be used alone as acceptance evidence without naming what is being measured.


