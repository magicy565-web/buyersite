# Independent knowledge unit: P0–P2 acceptance

Date: 2026-11-29, Asia/Shanghai. Incoming branch: `feat/standalone-learning-unit`,
commit `83a3ba7872ec206489d4566898130652359d7f99`. This record covers the completed
local service implementation and synthetic acceptance. It is not a production
library, model-quality, deployment, or publication approval.

## Delivered behavior

| Priority | Implemented and exercised                                                                                                                                                                                                                                                         |
| -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P0       | Independently runnable HTTP service and worker; private persistent SQLite; authenticated enterprise/actor roles; durable jobs, retries, cancellation, recovery, schedules and write fencing; full library discovery, version changes and conservative company/product recognition |
| P1       | Prioritized learning plans; in-app questions and persisted conversation; answers, corrections and reusable memory; upload supplements and source links; source retirement, withdrawal, review invalidation and freshness gates                                                    |
| P2       | Six-page Chinese management UI; desktop and 360px layouts; versioned confirmed-knowledge export; OpenAPI contract; read-only JavaScript client and Agent/MCP-host tool definitions; standalone package, environment example and systemd template                                  |

The unit lives in `collection/agent/` and `collection/unit/`. Its service/runtime
does not import Astro, the public website, the site builder, or a JavaScript
third-party dependency. The browser verifier uses the repository's existing
Playwright development dependency; it is not loaded by the independent runtime.

The runbook is [collection/STANDALONE-UNIT.md](../../collection/STANDALONE-UNIT.md).

## Observed results

Environment: Node 24.22.3, pnpm 11.25.0, Python 3.12, local PyMuPDF, python-docx,
openpyxl, Pillow and Tesseract. The available OCR languages were `eng` and `osd`.

| Check                                                                                                                                             | Observed result                                                                                                       |
| ------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `pnpm install --frozen-lockfile`                                                                                                                  | Passed with the existing lockfile                                                                                     |
| `pnpm test:collection`                                                                                                                            | **182 passed, 0 failed, 0 skipped**                                                                                   |
| Copied `collection/` to a new directory without the repository root or `node_modules`, then ran `npm test` without installing JavaScript packages | **176 passed, 0 failed, 0 skipped**; [standalone record](2026-11-29-knowledge-unit/standalone.json)                   |
| `pnpm test:site-builder`                                                                                                                          | **43 passed, 0 failed, 0 skipped**                                                                                    |
| Real browser + HTTP + SQLite + worker acceptance                                                                                                  | **23 assertions passed**, zero browser JavaScript exceptions; [browser report](2026-11-29-knowledge-unit/report.json) |
| Mobile layout                                                                                                                                     | All six pages had document width 360 at viewport width 360                                                            |
| ESLint for core, unit, tests, verifier and UI script                                                                                              | Passed                                                                                                                |
| Prettier and `git diff --check` for changed files                                                                                                 | Passed                                                                                                                |
| `pnpm check`                                                                                                                                      | 0 errors, 0 warnings, 3 existing unused-parameter hints                                                               |
| `pnpm check:contrast`                                                                                                                             | Passed; workbench text pairs separately measured at 4.98:1 or higher                                                  |
| OpenAPI schemas                                                                                                                                   | 27 schemas compiled with Ajv 2020; actual HTTP export/job/schedule responses validated                                |
| Default public `pnpm build`                                                                                                                       | Blocked by existing `PUBLIC_RELEASE_REVIEW_STALE`                                                                     |
| Existing private builder acceptance (`--static-only`)                                                                                             | `STATIC_PASS_BROWSER_NOT_TESTED`; Worker acceptance, private build and output verification passed                     |

The copied-directory tests are a repeat of the 176 core/service tests; the root
suite additionally includes six legacy collector tests. These are not additive
test counts. Browser checks refer to the new knowledge workbench. The private
site-builder acceptance deliberately used its existing static-only mode.

### Real execution and meaningful failure cases

- The new CLI test launches real child processes: `serve` receives an upload and
  queues it, stops, and separate `worker` and `serve` processes restart against
  the same database. The pending job completes without a semantic model and
  explicitly reports the missing provider. Both processes exit cleanly on SIGTERM.
- Queue tests use actual SQLite files, multiple connections, lease renewal,
  cancellation, expiry, retry, schedule coalescing and restart. Counts include
  jobs older than the public 500-row listing limit.
- Real child-process cancellation during an awaited extraction or transcription
  prevents late source parsing, candidate facts, analyses and job completion.
  Separate tests retire or supersede sources during inference and invalidate
  in-flight authenticated reads during access revocation.
- Upload, entity recognition, operator association, extraction, human review,
  conflict resolution, correction-memory reuse after restart, deferred answers,
  source supplements and source retirement execute against SQLite.
- A crash between durable upload reservation and queue insertion is recoverable.
  Reusing the request ID for different content is rejected before source writes.
  Invalid empty uploads do not reserve an ID. The full 25 MiB decoded upload
  limit is tested; oversized decoded files are rejected without persistence.
- Complete library snapshots detect new revisions, withdrawal, same-version
  review-metadata changes and authorization loss. Invalid or changing snapshots
  durably close the freshness gate. Expired library evidence cannot enter a later
  model's learning context or the consumer's current fact set.
- Missing transcription and image-vision hooks can be configured after restart;
  the next sync reparses those incomplete sources, associates them and learns
  candidates. Ready parses remain cached. Local OCR/language changes still use
  explicit `reparse:true` recovery.
- HTTP tests cover authentication, roles, tenant isolation, fixed host/origin,
  rejection of HTTP-origin downgrades for a configured HTTPS host, bounded JSON
  and streamed uploads, explicit routes, restrictive CSP, private data handling,
  weak semantic ETags, pagination and safe query errors.
- The browser checks actual mutation persistence, evidence display, inert source
  HTML, correction, answers, retirement, classification, reparse requests,
  deferral/resumption, conflict resolution, schedules and job controls. A
  deliberately injected HTTP 503 keeps the form open, preserves user input and
  produces no success message. Tokens remain absent from browser storage.
- Existing parser tests execute generated real PDFs, scans, PNGs, DOCX and XLSX
  files. The standalone copy exposed one old test's repository-root Python import;
  it was changed to resolve the parser relative to the test file.

### Screenshots

All screenshots use synthetic products, deterministic extraction and temporary
random test credentials. No credentials are visible or retained in the report.

- [Desktop overview](2026-11-29-knowledge-unit/overview-desktop.png)
- [Desktop questions and conversation](2026-11-29-knowledge-unit/questions-desktop.png)
- [360px knowledge review](2026-11-29-knowledge-unit/knowledge-mobile.png)

Reproduce with `node collection/unit/ui-acceptance.mjs` after installing a
Playwright Chromium runtime, or set `KNOWLEDGE_UI_CHROMIUM_PATH` to an existing
compatible executable. `KNOWLEDGE_UI_ARTIFACT_DIR` selects the report directory.

## Public build gate and compatibility

The public release gate was retained unchanged. Its approved fingerprint was
already stale on the incoming PR branch. The baseline was recomputed directly
from Git objects using the same selected files and normalized publication
settings as `scripts/release-gate.mjs`:

| Baseline item                   | Value                                                              |
| ------------------------------- | ------------------------------------------------------------------ |
| Incoming commit                 | `83a3ba7872ec206489d4566898130652359d7f99`                         |
| Publication mode                | `public`                                                           |
| Incoming calculated fingerprint | `c7a142f7c2eb76e56951ec6a099d9beb48211fc852062dae96246f3fd3cefb2c` |
| Retained approved fingerprint   | `76fdf7b32ede89a993d33e28c57b2e3c759d6d8fbf8289646035ac2a51c97272` |

No release report, publication mode or gate was modified to obtain a pass.
The existing private-edition path built successfully with output inventory hash
`d641419eceb2db83afd8492b1a84ed3880ee5f77df1445f8e2bf34060d7a4ae0`.
Its local generated run record is
`.generated/acceptance/2026-11-28T18-03-26-642Z/report.json` (UTC timestamp,
2026-11-29 in the user-facing timezone). Generated site artifacts remain excluded
from Git. The knowledge unit starts independently of this website build gate.

## Explicit production boundaries

Library transport and remote semantic/ASR/vision output in these checks are
fixtures or configured test hooks. They verify contracts and orchestration,
not live service authorization or recognition accuracy. No production library
session, real enterprise document, production model credential, remote service
registration, systemd installation, public deployment or publication was used.

Chinese OCR language data is not installed in this environment. Real Chinese
scans, long/noisy speech, product diagrams, embedded images and production model
quality remain deployment acceptance items. Existing parser budgets and partial
content warnings are retained.

The deployment template must be configured for the target host's account,
private storage, TLS proxy, origin and secrets. Its installation and operational
backup/restore drill are not claimed as executed. Source retirement preserves
originals and audit history; it is not physical deletion. Revocation is observed
on the next authorized read or sync, with a bounded freshness window in between.
There is no outbound email/Slack channel, autonomous fact approval, publishing,
or bundled MCP transport. The completed P0–P2 result is the independently
runnable service and its local acceptance evidence.
