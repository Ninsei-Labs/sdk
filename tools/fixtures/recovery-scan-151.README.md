# Recorded recovery-scan fixture

`recovery-scan-151.json.gz` is a compact capture of mainnet blocks `2,000,000`-`2,000,150` (151 blocks, 1,297
transactions) used by `tools/bench-recovery-scan.mjs`.

- Source: `https://xmrchain.net/api/rawblock/{height}` and `/api/rawtransaction/{hash}`.
- Each transaction keeps `extra`, `vout`, `rct_signatures` and `unlock_time`; the prunable RingCT body is dropped
  because the scanner never reads it.
- The address is a throwaway primary mainnet address. No output belongs to it, so every transaction exercises the
  foreign-output path that became expensive in 0.65.0.
- The fake daemon in the benchmark serves these blocks and transactions from memory. It makes no network request.

The fixture was recorded on 2026-12-06. To reproduce a CPU comparison, run the same harness from a worktree of the
old release with the same fixture and compare `medianCpuMs`; do not compare numbers from different fixtures or
different hosts.

    node tools/bench-recovery-scan.mjs --iterations=3
    node tools/bench-recovery-scan.mjs --json > recovery-scan.json
