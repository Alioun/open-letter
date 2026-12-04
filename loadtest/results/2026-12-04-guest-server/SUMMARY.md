# Current workload results

No tested quota met every benchmark target in every run.

Measured 2026-12-04T03:49:26.851Z. 100,000 seeded signers, 100 equivalent polling tabs, and 1 signature submission per second. Each run holds the workload for 60 seconds. Values show median [minimum, maximum] across all available measurements, including failed runs. Startup failures have no latency measurement.

| App quota | Passed | Visitor p95, ms | Signup p95, ms | Admin p95, ms | Peak container memory, MiB | Startup, s | Queue drain after load, s |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1:512m | 0/3 | 99.3 [95.4, 107.1] | 554.7 [459.0, 698.8] | 1392.7 [1016.0, 1811.8] | 259.2 [154.4, 264.8] | 7.8 [7.8, 8.6] | 2.9 [2.8, 3.0] |

| App quota | Requests / HTTP failures | Dropped iterations | Persisted signatures | Mail accepted | Page views / expected | Peak generator CPU, percent of one core |
| --- | --- | --- | --- | --- | --- | --- |
| 1:512m | 6416 / 0 | 0 | 182 | 212 | 182 / 182 | 11.8 [11.5, 12.3] |

| App quota | Mean app CPU, percent of one core | CPU throttled during load, ms | Peak cgroup memory charge, MiB |
| --- | --- | --- | --- |
| 1:512m | 36.8 [36.1, 37.3] | 157.2 [77.8, 235.2] | 264.2 [261.2, 268.5] |

An equivalent tab polls twice every ten seconds. Ten percent of ticks fetch the document, its linked bundles and public data. Each run adds signatures, one search per second, five admin reads every five seconds, built-in statistics, and a ten-recipient campaign. HTTP signup timing ends at the durable enqueue. Queue drain timing continues until all expected mail is accepted by the local TLS server.

Passing requires k6 thresholds and checks, no dropped iterations, matching signer/mail/page-view counts, ten completed campaign deliveries, no pending or dead email jobs, and no app OOM or restarts. Container memory is Docker's sampled working set, not process RSS. The cgroup peak records the highest total memory charge, including cache and startup, without sampling. The generator and Mailpit run outside the app quota.

- current-n100000-cpu1-mem512m-r1: http_req_duration{scenario:admin}: p(95)<1000
- current-n100000-cpu1-mem512m-r2: http_req_duration{scenario:admin}: p(95)<1000
- current-n100000-cpu1-mem512m-r3: http_req_duration{scenario:admin}: p(95)<1000
