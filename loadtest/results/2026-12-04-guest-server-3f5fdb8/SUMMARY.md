# Current workload results

No tested quota met every benchmark target in every run.

Measured 2026-12-04T03:27:41.758Z. 100,000 seeded signers, 100 equivalent polling tabs, and 1 signature submission per second. Each run holds the workload for 60 seconds. Values show median [minimum, maximum] across all available measurements, including failed runs. Startup failures have no latency measurement.

| App quota | Passed | Visitor p95, ms | Signup p95, ms | Admin p95, ms | Peak container memory, MiB | Startup, s | Queue drain after load, s |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1:512m | 2/3 | 24.5 [5.4, 61.3] | 174.7 [35.1, 234.4] | 958.3 [488.1, 1286.2] | 153.0 [142.0, 154.1] | 7.3 [6.1, 7.6] | 2.4 [2.1, 2.9] |

| App quota | Requests / HTTP failures | Dropped iterations | Persisted signatures | Mail accepted | Page views / expected | Peak generator CPU, percent of one core |
| --- | --- | --- | --- | --- | --- | --- |
| 1:512m | 5908 / 0 | 0 | 182 | 212 | 182 / 182 | 11.5 [11.4, 13.6] |

| App quota | Mean app CPU, percent of one core | CPU throttled during load, ms | Peak cgroup memory charge, MiB |
| --- | --- | --- | --- |
| 1:512m | 33.2 [28.2, 34.0] | 87.7 [76.9, 178.0] | 258.4 [251.0, 259.8] |

An equivalent tab polls twice every ten seconds. Ten percent of ticks fetch the document, its linked bundles and public data. Each run adds signatures, one search per second, five admin reads every five seconds, built-in statistics, and a ten-recipient campaign. HTTP signup timing ends at the durable enqueue. Queue drain timing continues until all expected mail is accepted by the local TLS server.

Passing requires k6 thresholds and checks, no dropped iterations, matching signer/mail/page-view counts, ten completed campaign deliveries, no pending or dead email jobs, and no app OOM or restarts. Container memory is Docker's sampled working set, not process RSS. The cgroup peak records the highest total memory charge, including cache and startup, without sampling. The generator and Mailpit run outside the app quota.

- current-n100000-cpu1-mem512m-r1: http_req_duration{scenario:admin}: p(95)<1000
