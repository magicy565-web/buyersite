# Independent understanding and learning unit — P3–P5 verification

Verified on **2026-11-29 (Asia/Shanghai)**. This increment builds on the P0–P2 standalone unit in PR #25, whose incoming head was `4146b8184eaa88757ca6f5b36b0de33ca3cbb471`. The package is now `@buyersite/knowledge-unit` **0.4.0**. It retains its own SQLite persistence, worker, private HTTP API, CLI, and management UI inside `collection/`.

The implementation and local acceptance are complete for the scope below. Production library access and live extraction, speech, and vision quality have **not** been accepted. The public Buyersite release remains subject to its existing release gate.

## Delivered scope

| Priority | Implemented behavior                                                                                                                                                                                                                                                                                                                       |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| P3       | Bounded PDF page rendering and visual-provider integration; original text/OCR and separate page-vision evidence; richer DOCX/XLSX structure; real ASR timestamps and speaker labels when returned; language/glossary hints; processor diagnostics; invocation usage and optional host-priced cost estimates; reproducible text evaluation. |
| P4       | Five company/product learning profiles; explicit aliases; immutable source-segment assignments for mixed-product material; evidence-bearing relationships with candidate, confirmation, rejection, withdrawal, freshness filtering, history, and bounded pagination.                                                                       |
| P5       | Actor-owned interviews with one current question, explicit goals, pause/resume, unknown-answer deferral, optimistic versions, durable answer outbox, restart/retry recovery, and separate confirmed/correction/alias/dialogue/strategy memory layers.                                                                                      |

The management UI has eight pages, including **学习访谈** and **知识关系**. **运行设置** now distinguishes configuration, reachability, capability probes, and evaluation scope. See the [integrated guide](../../collection/UNDERSTANDING-AND-LEARNING.md) for exact API examples, host configuration, limits, and operating procedures.

## Executed local checks

| Check                                                   | Observed result                                            | Scope                                                                                                                                    |
| ------------------------------------------------------- | ---------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm test:collection`                                  | **274 passed**, 0 failed, 0 skipped                        | Collection core, independent unit, and six legacy compatibility tests.                                                                   |
| `npm test` from a separate copy of `collection/`        | **268 passed**, 0 failed, 0 skipped                        | No root application or npm dependencies copied/installed. Python document dependencies and local OCR remain host prerequisites.          |
| `pnpm test:site-builder`                                | **43 passed**, 0 failed                                    | Existing site-builder regression suite.                                                                                                  |
| `pnpm exec eslint collection/agent/ collection/unit/`   | Passed                                                     | Collection and independent-unit JavaScript.                                                                                              |
| `pnpm check`                                            | **0 errors, 0 warnings, 3 existing hints**                 | Hints remain in unrelated runtime/site-builder files.                                                                                    |
| OpenAPI component compilation with Ajv 2020 and formats | **33 schemas compiled**, 43 documented paths               | Contract version 1.1.0, OpenAPI 3.1.0. Consumer knowledge export retains its 1.0 schema.                                                 |
| Real-browser UI acceptance                              | **29 assertions passed**, no browser JavaScript exceptions | Real HTTP server, SQLite, and worker; deterministic local extraction provider.                                                           |
| Mobile layout                                           | **8 pages at 360 px**, no page overflow                    | Screenshots and browser width checks.                                                                                                    |
| `node collection/unit/evaluate-cli.mjs --output …`      | **6/6 synthetic fixtures passed**                          | Deterministic contract fixtures; this is not a measurement of model accuracy.                                                            |
| `pnpm build`                                            | **Blocked: `PUBLIC_RELEASE_REVIEW_STALE`**                 | The incoming branch had the same release-review problem. Release approval, fingerprints, public content, and gate code were not changed. |

Runtime: Node.js **24.22.3**, Python **3.12.14**. The browser acceptance used the working local Chromium binary through `KNOWLEDGE_UI_CHROMIUM_PATH`.

Machine-readable evidence:

- [Verification results](2026-11-29-understanding-learning/verification-results.json)
- [UI assertions and all eight mobile width checks](2026-11-29-understanding-learning/ui-report.json)
- [Actual local processor diagnostics](2026-11-29-understanding-learning/local-diagnostics.json)
- [Synthetic evaluation report](2026-11-29-understanding-learning/fixture-evaluation.json)

The 268 standalone tests overlap with the 274 collection tests; they are a separate independence check, not additional unique tests. The synthetic evaluation and browser fixture provider do not establish production model performance. Earlier P0–P2 private-build acceptance remains documented separately and was not repeated as part of this increment.

## Behavioral evidence

### Multimodal parsing and product scope

- PDF fixtures exercise actual local parsing and page rendering. Transport fixtures validate the image payload, accompanying same-page text, preserved `pN` IDs, separate `pN-vision` segments, uncertainty warnings, page/time budgets, and partial results when vision is unavailable or fails.
- DOCX/XLSX fixtures preserve document/table/sheet/cell structure. ASR transport tests preserve supplied time/speaker information and do not fabricate information when a response omits it.
- A selected set of existing segment IDs is persisted with each source/entity binding. Extraction and evidence validation both use that selection.
- Concurrent first analyses cannot commit different scopes to the same source/entity binding, including failure and missing-provider paths. Scoped assignments cannot silently expand on retry or reparse.
- If `p1` was selected before `p1-vision` existed, enabling vision later does not include the new segment automatically. Configure processors before assignment; retire and upload a new source to change scope.

### Relationships and consumer eligibility

- Descriptor nodes retain the complete fact value, including versions, exclusions, and conditions. A certification declaration does not become an assertion of certificate validity.
- Manufacturing and supply relationships require explicit relationship-field evidence naming the other registered endpoint and reviewer confirmation.
- Candidates cannot enter the default usable graph. Conflicts, retirement, replacement, revoked library access, or expired freshness block affected current edges while preserving history.
- Human review, idempotent requests, entity renames, endpoint/evidence snapshots, pagination, and semantic versions are covered by module and HTTP tests.
- Library diagnostics run through the same reconciliation boundary as normal listing. A failed probe immediately suspends affected remote evidence; a later successful listing alone cannot restore eligibility without an authorized exact-source read.

### Durable interviews and learning memory

- Reply acceptance saves the unchanged answer and exact displayed question context before ingestion. A durable outbox recovers crashes before and after upload delivery using a stable request ID.
- Previously accepted answers can recover after their original question closes. Ordinary new uploads cannot bypass the current-question check.
- Question context helps interpret a short answer for its original entity only. It remains untrusted context and is never accepted as a source quotation.
- Replies enter ordinary source parsing and candidate review. The interview and model cannot confirm their own output.
- Actor/enterprise isolation, stale-version rejection, duplicate requests, concurrent replies, cancellation, pause during asynchronous work, and restart recovery have targeted tests.
- Unknown answers retain the unanswered question and can resume. An unchanged question receives at most one additional clarification before pausing for new material.
- Confirmed and correction memory excludes invalid, disputed, and freshness-blocked evidence. Unverified dialogue and actor-owned strategy preferences remain separately labeled.

### Invocation accounting and browser state

- A real queued test task records **105 provider invocations** through a deterministic HTTP transport. All 105 survive database reopen; saving the same invocation snapshots again does not double-count them.
- Metrics persist only allowed scalar usage/cost metadata. Cost estimates require host-supplied rates and compatible returned usage. Missing prices or usage remain explicitly unpriced.
- These are checkpointed application records, not a provider billing ledger; cancellation, crashes before checkpointing, and custom providers without invocation reporting have documented limits.
- Browser acceptance covers candidate review, correction, deferred questions, assignment, schedules/jobs, interview pause/resume and memory, relationship review/withdrawal, and diagnostic/evaluation jobs.
- Failed entity-session loads and delayed responses from a previously selected interview cannot populate the current entity's view. All eight pages fit the tested mobile viewport.
- Viewer/operator/reviewer controls, inert source HTML, in-memory access tokens, and logout/reload behavior remain verified.

## Visual review

These screenshots come from the successful 29-assertion browser run. They show synthetic enterprise/product material and the deterministic local extraction fixture. In particular, an extraction provider marked configured in a screenshot is the test fixture, not a production model connection.

| View                           | Evidence                                                                |
| ------------------------------ | ----------------------------------------------------------------------- |
| Desktop interview              | [Screenshot](2026-11-29-understanding-learning/interview-desktop.png)   |
| Mobile interview               | [Screenshot](2026-11-29-understanding-learning/interview-mobile.png)    |
| Evidence-bearing relationships | [Screenshot](2026-11-29-understanding-learning/graph-desktop.png)       |
| Diagnostics and evaluation     | [Screenshot](2026-11-29-understanding-learning/diagnostics-desktop.png) |

Desktop and mobile screenshots were visually inspected. The existing interface palette was retained.

## Actual connection status and remaining acceptance

The separate local probe requested `chi_sim+eng`. Python execution succeeded and the PDF, Word, Excel, and image dependencies imported. These dependency checks do not certify document-recognition quality. Tesseract is available with **`eng` and `osd`**; **`chi_sim` is missing** locally, so this requested OCR configuration is incomplete.

No production library adapter, semantic extractor, speech model, or vision model was configured for this acceptance. Their probe results are `configured: false`, `reachable: null`, and `capability_verified: false`. No customer files were sent to remote models.

Production acceptance requires host-managed credentials/configuration, installed Chinese OCR data, authorized library documents, and representative labeled samples. Test dense brochures, mixed-product pages, actual recordings, units/conditions, correction reuse, conflicts, and source withdrawal. A small synthetic capability probe establishes only its stated scope, not enterprise-document accuracy.

## Independent CI and release status

The new [knowledge-unit workflow](../../.github/workflows/knowledge-unit.yml) installs document dependencies and Chinese OCR, tests a copied standalone package, runs fixture evaluation and desktop/mobile UI acceptance, and preserves reports. Its required inputs are scoped to `collection/` and its workflow file. It does not alter or bypass the public-site release gate.

Remote Actions execution must be checked on the new pull request. Local results above do not imply a green remote run. At the time of this record, no merge, public deployment, production provider configuration, or release approval was performed.
