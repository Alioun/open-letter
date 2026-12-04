# Bot check acceptance on a slower host

This run checks the sign-up bot check and abuse guard against the benchmark targets. It compares `main` with the last commit before that work, 3f5fdb8, on the same host and with the same settings. Neither version meets every target in every run on this host. The admin p95 limit of one second fails on both, in every `main` run and in one of three 3f5fdb8 runs. Every other check passes on `main`.

## Source and command

`main` was measured at 2873f8a with the seed change in this commit. The [3f5fdb8 results](../2026-12-04-guest-server-3f5fdb8/SUMMARY.md) used that commit's own load test, which predates the bot check.

```bash
TABS=100 TIERS=1:512m REPEATS=3 HOLD=60 OUT=results/2026-12-04-guest-server bun loadtest/run-current.js
bun loadtest/summarize-current.js loadtest/results/2026-12-04-guest-server
```

The host is an Intel Celeron N5105 with 4 cores and 15.5 GiB of RAM, running Linux 7.0 and Docker 29.1. It is much slower per core than the Ryzen 5 5600X behind the [November results](../2026-11-09-verified-boundary/NOTES.md), where the 512 MiB quota passed 5/5 with an admin p95 of 400 to 584 ms. Load averages before each run were 5 to 8.5, from the run's own image build, seed and answer solving.

## Results

Values are median [minimum, maximum] across three runs, in milliseconds.

| Source  | Runs meeting every target | Public p95         | Signature p95        | Admin p95               | Mean app CPU, % of one core |
| ------- | ------------------------- | ------------------ | -------------------- | ----------------------- | --------------------------- |
| 3f5fdb8 | 2/3                       | 24.5 [5.4, 61.3]   | 174.7 [35.1, 234.4]  | 958.3 [488.1, 1286.2]   | 33.2 [28.2, 34.0]           |
| `main`  | 0/3                       | 99.3 [95.4, 107.1] | 554.7 [459.0, 698.8] | 1392.7 [1016.0, 1811.8] | 36.8 [36.1, 37.3]           |

On `main` the signature column times `/api/sign` alone. The challenge the form fetches first had a p95 of 453 to 825 ms. All six runs served every request without an HTTP failure or a dropped iteration, persisted every signature, accepted every mail and finished the campaign.

## What `main` adds per sign-up

Each sign-up on `main` fetches a proof-of-work challenge, sends a solved answer, records it as used and writes one sign-up log entry. The runner solves the answers before traffic starts, outside the app's quota, which took 45 to 64 seconds per run. The extra requests and writes go through the one serialized database queue, so admin reads, the heaviest requests, wait longer behind them.

## Fixes found by this run

Earlier runs of `main` on this host failed signature and search p95 too. Three causes were fixed before these measurements:

- Every sign-up's log entry cleared the public read cache (c06b782).
- The public search and counts read every matching row instead of their indexes (2873f8a). At 100,000 signers the search's count took 298 ms instead of 28 ms on an Apple M-series Mac.
- The seed recorded no details choice for any signer. On `main` the region is public only with that choice, so the searches for "berlin" and "hamburg" matched nobody. Each fell back to the fuzzy scan of the newest 20,000 signers, which took about one second on this host. The seed now records the choice for about half of the signers.

Any search without a substring hit still runs that fuzzy scan, as on 3f5fdb8. Its result is cached per term until the next public change, and the cache scans again once the entry is 60 seconds old.

## Limits

These runs establish no capacity on the recommended hardware. Rerun the [hardware tests](../../README.md) on the intended server before relying on the one-second admin target there.
