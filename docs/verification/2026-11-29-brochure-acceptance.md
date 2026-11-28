# Real brochure intake and independent hub verification

Verified on **2026-11-29 (Asia/Shanghai)** against PR #27's incoming head `a5be1faf847f1bef1af102fc2091717776b43352`. The independent package is now **0.6.0**, with OpenAPI **1.2.0** and the existing confirmed-knowledge export schema **1.0**.

## Implemented and checked

- The private host prepares PDFs up to 128 MiB / 1,000 pages into bounded excerpts. Each excerpt stays within the ordinary 25 MiB parser limit; batches default to eight pages, with an explicit one-to-twenty-page setting and adaptive splitting when bytes require it. Preparation retains a complete original snapshot, hashes, page ranges and a serializer version. Verification regenerates excerpts from that snapshot to check their original-page correspondence.
- Import queues each verified excerpt into the existing durable intake. Stable per-actor receipts resume interrupted submissions. Cancelled or failed jobs require explicit recovery; withdrawn sources remain withdrawn. Source identity includes the complete original descriptor and excerpt bytes. Coverage uses current active source state and distinguishes page inspection, text availability, visual review and human confirmation.
- Persisted evidence retains original PDF page numbers, excerpt-local page numbers, the original descriptor and excerpt hash. Local rendering still addresses the excerpt. The workbench shows and searches the original name and page range, including long Chinese names on mobile screens.
- PDF extraction excludes text demonstrably covered by later opaque simple filled rectangles. The same characters are excluded from layout blocks. Uncertain clipping, overlap, transparency or complex paths remain explicit review warnings. Colors alone do not determine text visibility.
- The hub now follows an actual company -> product -> statement graph path, including statement conditions. Discovery progresses past already-known demands; budget-blocked admissions do not starve dispatched-job polling. MCP framing is bounded during buffering and recovers after oversized frames.
- A previously order-dependent graph test now locates the requested relation by ID. UUID ordering relative to derived edge IDs never guaranteed that it was the first edge; the full suite exposed that flaky assertion.

The APIs and operating procedure are in [BROCHURES.md](../../collection/BROCHURES.md), [HUB.md](../../collection/HUB.md) and [STANDALONE-UNIT.md](../../collection/STANDALONE-UNIT.md).

## Actual verification results

| Check                                                                     | Observed result                                                                                                 |
| ------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `pnpm test:collection`                                                    | **329 passed**, 0 failed, 0 skipped                                                                             |
| Standalone copied `collection/`, no host application or root dependencies | **323 passed**, 0 failed, 0 skipped                                                                             |
| `pnpm test:site-builder`                                                  | **43 passed**, 0 failed, 0 skipped                                                                              |
| Actual hub/core/worker/MCP/recovery tests                                 | **25 passed**, included in the collection total                                                                 |
| Brochure preparation regressions                                          | **15 passed**, included in the collection total                                                                 |
| Brochure host-import and provenance regressions                           | **6 passed**, included in the collection total                                                                  |
| PDF text-visibility regressions                                           | **9 passed**, included in the collection total                                                                  |
| Workbench browser acceptance                                              | **33 assertions passed**, zero JavaScript exceptions                                                            |
| Eight workbench pages at 360 px                                           | Every measured document width was **360 px**; long brochure source/evidence dialogs also passed overflow checks |
| ESLint for `collection/agent`, `collection/unit`, `collection/hub`        | Passed                                                                                                          |
| `pnpm check`                                                              | **0 errors, 0 warnings, 3 pre-existing hints**                                                                  |
| OpenAPI schema compilation                                                | **34 components**, 43 paths, compiled with Ajv 2020                                                             |
| Synthetic evaluation                                                      | Six fixture cases passed; fixture contracts do not establish model accuracy                                     |
| Default public `pnpm build`                                               | Blocked by existing **`PUBLIC_RELEASE_REVIEW_STALE`**                                                           |
| Docker build/run                                                          | Not executed: Docker is not installed in this environment                                                       |

The standalone and component counts overlap with the main collection suite. They are independence and scope checks, not additional unique tests. Node was **24.22.3**; PyMuPDF was **1.26.6**. Simplified Chinese and English OCR data were configured for real-document processing. The public release gate, review fingerprint and publication approval were not changed.

### Browser evidence

The new browser scenario generates a synthetic 300-page PDF, imports fifteen excerpts, assigns original page 270 to a synthetic product and checks its excerpt-local page 10. It verifies original-name/range search, source details, candidate evidence and mobile rendering through the real HTTP, SQLite and worker boundaries.

See the [browser report](2026-11-29-brochure-acceptance/ui-report.json), [desktop materials view](2026-11-29-brochure-acceptance/brochure-materials-desktop.png), [mobile materials view](2026-11-29-brochure-acceptance/brochure-materials-mobile.png), [desktop evidence](2026-11-29-brochure-acceptance/brochure-evidence-desktop.png) and [mobile evidence](2026-11-29-brochure-acceptance/brochure-evidence-mobile.png). All committed browser fixtures and images are synthetic.

## Private real-document acceptance

Two user-supplied enterprise brochures were processed locally. Their originals, names, hashes, quotations, business facts, database and detailed review report remain outside the repository. The anonymous coverage summary is:

| Private sample                   | PDF pages | Excerpts | Pages inspected | Pages with text | Processing failures |
| -------------------------------- | --------: | -------: | --------------: | --------------: | ------------------: |
| Scanned facing-page catalog      |        58 |       15 |              58 |  58 through OCR |                   0 |
| Large catalog with embedded text |       300 |       38 |             300 |             298 |                   0 |
| Total                            |   **358** |   **53** |         **358** |         **356** |               **0** |

The two pages without readable body text were rendered and visually checked: both are full-page scene photographs. They are inspected pages awaiting visual interpretation, not silently discarded pages. All 53 actual worker jobs succeeded with `needs_classification` as their result. All 53 sources remain active in the local acceptance database; none was automatically assigned or confirmed. All 358 pages still have pending automated visual review because no live vision provider was configured.

Nineteen representative review cases were checked against original page renders. They cover branding, model/size associations, paired product codes, commercial qualifiers, diagram labels, OCR discrepancies and hidden PDF template text. This is a manually checked sample set, not a catalog-wide semantic extraction result or a model accuracy benchmark. OCR errors remain reviewable; single-value sizes, nominal widths, full dimensions and drawing labels are not interchangeable. Catalog ownership does not establish a manufacturer or supplier relationship.

The actual acceptance database was backed up with `VACUUM INTO`, verified with hash and SQLite integrity checks, restored to a new path, and reopened through the real unit. Recovery preserved **53 active sources and 53 successful jobs**, with zero registered entities and zero automatically confirmed facts. A recoverable private data pack also retains the complete preparation directories: SQLite alone contains the excerpts and provenance, not the complete original snapshot or preparation manifest.

## Remaining integration boundaries

Production library authorization, live semantic/vision/transcription services, container operation and deployment-host recovery remain unverified. Local OCR and text intake do not substitute for those checks. Long-PDF intake is a private host CLI/API workflow; the browser's 20 MiB upload limit and the ordinary service/parser limits remain in effect. Product assignment and knowledge confirmation still use the existing authenticated review flow.

Remote CI must be checked on the published commit. Earlier PR #27 run `46180586452` failed before any job steps or runner were recorded; its cause was not established. Local passing checks are not reported as remote CI success. The public release-review failure is independent of the standalone package, which starts without the public website build.

Machine-readable aggregate results are in [verification-results.json](2026-11-29-brochure-acceptance/verification-results.json).
