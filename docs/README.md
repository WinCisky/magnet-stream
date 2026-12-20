# docs/

| file | what |
|---|---|
| `architecture.md` | **Magnet Streaming Architecture** — Markdown export of the design document, provided by a human (agents do not write it). § references elsewhere are its section titles. |
| `design.md` | UI design: principles, reference viewports (iPhone SE 375×667, desktop 1920×1080), tokens, component hierarchy, screen and player-control specs |
| `tunnel-protocol.md` | byte-level spec of the browser ↔ gateway tunnel |
| `discovery-api.md` | the VPS `GET /peers` NDJSON stream and `/metadata` |
| `storage.md` | piece storage (OPFS) and session memory (IndexedDB) |
| `player.md` | player internals: which player, the byte path (libmedia cursor, streaming worker), start/resume holds, seeks, failures and their recovery, known limitations |
| `measurements.md` | the three phase numbers: definitions, budget (40 billed requests/GB), synthetic and real-world tables |
| `operations.md` | operations runbook: automatic deploy of gateway and site, one-time setup, rollback; manual deploy and rollback of the VPS service, memory budgets, logging, request limits, default data path, troubleshooting, every environment variable by component |
| `spike-report.md` | Phase 0 measurement (`tools/spike`): how to run it, results and decision |
| `decisions/cast.md` | decision record and findings of the Chromecast work: path A vs B, device results and findings |
| `decisions/cast-hls.md` | proposal, not scheduled: Cast through Google's media player (HLS/DASH) to choose the audio language and play any video; design, security, risks, spike questions |
| `decisions/utp.md` | decision record: uTP library vs own implementation for the VPS gateway, with evidence |
| `decisions/turn.md` | explained, not scheduled: a TURN relay for WebRTC peers (what it would take, costs, recommendation) |
