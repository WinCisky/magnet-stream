# docs/

| file | what |
|---|---|
| `architecture.md` | **Magnet Streaming Architecture** — Markdown export of the design document, provided by a human (the agent does not write it). The tasks' § references are its section titles. |
| `design.md` | UI design document of the UX round (plan 2.0): principles, reference viewports (iPhone SE 375×667, desktop 1920×1080), tokens, component hierarchy, screen and player-control specs, known inconsistencies for the U5 audit |
| `tunnel-protocol.md` | byte-level spec of the browser ↔ gateway tunnel (M1-04) |
| `spike-report.md` | Phase 0 measurement template and decision (M1-07 / M1-08) |
| `discovery-api.md` | the VPS `GET /peers` NDJSON stream (M2-02) |
| `measurements.md` | the three phase numbers: definitions, budget (40 billed requests/GB), synthetic and real-world tables (M2-09) |
| `decisions/cast.md` | decision record and findings of the Chromecast work (U4): path A vs B, device results, U4-04 findings, device findings, retest lists |
| `decisions/cast-hls.md` | proposal, not scheduled: Cast through Google's media player (HLS/DASH) to choose the audio language and play any video; design, security, risks, spike questions |
| `decisions/cast-hls-tasks.md` | the tasks of that proposal by milestone (CH0…CH5), with sizes, executors, dependencies and human gates |
| `decisions/utp.md` | decision record: uTP library vs own implementation for the VPS gateway, with evidence and the split of M4-04 (M4-03) |
| `operations.md` | operations runbook: automatic deploy of gateway and site, one-time setup, rollback (M2-10); manual deploy and rollback of the VPS service, memory budgets, logging, request limits, default data path, troubleshooting, every environment variable by component (M5-04) |
| `player.md` | player internals: which player, the byte path (libmedia cursor, streaming worker), start/resume holds, seeks, failures and their recovery, review findings and known limitations |
| `improvements.md` | work found by the post-M5 review (historical log; IMP-07 still unscheduled): `.torrent` files, WebRTC and web seed robustness, TURN explained; status per item and a log |
