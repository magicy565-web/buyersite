# Private brochure preparation and import

The independent knowledge unit can prepare a long PDF as a private original snapshot and a complete set of bounded page excerpts. Each excerpt retains its original file identity and physical PDF page range. Import queues the excerpts for parsing and classification; entity assignment and fact confirmation remain separate steps.

This is a local host workflow. It accepts filesystem paths through the CLI or trusted host API. Ordinary HTTP uploads retain the 25 MiB source and 80-page PDF limits; the browser upload limit remains 20 MiB. HTTP clients cannot supply authoritative `document_origin` metadata.

## Runtime and storage

Copy the complete `collection/` directory to run it independently of the site. Use Node 24+, Python 3.10+, and the Python packages in `agent/requirements.txt`. No root-site build or JavaScript dependency installation is needed for these commands. Keep original PDFs, prepared directories, databases, WAL files, exports, credentials, and logs outside the public repository and any served directory.

The following examples use a synthetic `demo-products.pdf` and host-owned paths. Create the parent directories before preparing a brochure:

```sh
cd /srv/knowledge-unit
install -d -m 0700 /srv/knowledge-demo/private /srv/knowledge-demo/input
python3 -m venv /srv/knowledge-demo/private/python
/srv/knowledge-demo/private/python/bin/pip install -r agent/requirements.txt

export KI_PYTHON=/srv/knowledge-demo/private/python/bin/python
export KI_ENTERPRISE_ID=demo-enterprise
export KI_ACTOR_ID=brochure-operator
export KI_DATABASE_PATH=/srv/knowledge-demo/private/knowledge.sqlite
export KI_OCR_LANGUAGE=chi_sim+eng
```

Install Tesseract and the languages used by the material. On Debian/Ubuntu, the relevant packages are `tesseract-ocr`, `tesseract-ocr-eng`, and `tesseract-ocr-chi-sim`. Check the installed languages with `tesseract --list-langs`; setting `KI_OCR_LANGUAGE` does not install them. Set `TESSDATA_PREFIX` only when the host uses a separate language-data directory. Both the importer and worker must use the intended Python and OCR configuration.

Chinese and English scanned text can be processed locally once these dependencies are available. Without a configured semantic or page-vision provider, parsing/OCR can still run and missing capabilities remain explicit. Successful OCR does not establish that a model service, enterprise library, or visual-understanding service is connected.

## CLI: prepare, import, process, inspect

From the standalone package directory:

```sh
node unit/brochure-cli.mjs prepare \
  /srv/knowledge-demo/input/demo-products.pdf \
  /srv/knowledge-demo/private/prepared-demo \
  4

node unit/brochure-cli.mjs import \
  /srv/knowledge-demo/private/prepared-demo
```

The optional final `prepare` argument is pages per excerpt. The default is 8; this example uses 4 to leave more OCR time for each scanned batch. `prepare` needs the local input, an existing output parent, and Python; it does not require a database, actor, enterprise, or model configuration. Its destination must be new. It writes an unchanged `original.snapshot.pdf`, deterministic excerpt files, and `manifest.json` in a private directory.

`import` requires the enterprise, actor and database configuration shown above. It verifies the original and every excerpt before queuing uploads. It does not start or wait for a worker. Run the worker in a separate terminal or managed process with the same enterprise, database and processor configuration:

```sh
node unit/cli.mjs worker
```

Inspect current results from another terminal:

```sh
node unit/brochure-cli.mjs status \
  /srv/knowledge-demo/private/prepared-demo
```

The equivalent package-script form is `pnpm brochure prepare ...`, `pnpm brochure import ...`, or `pnpm brochure status ...`, run within `collection/`. CLI results are JSON. The `status` operation verifies the prepared files again and recomputes coverage from current database state; it does not trust a saved success label. To review and assign materials interactively, start the authenticated workbench as described in [STANDALONE-UNIT.md](STANDALONE-UNIT.md).

## Host API

The package exports the high-level importer and lower-level preparation helpers:

```js
import {
  prepareBrochure,
  verifyBrochure,
  readBrochurePart,
} from '@buyersite/knowledge-unit/brochure-preparation';
import { importBrochure, brochureStatus } from '@buyersite/knowledge-unit/brochure';

// The host owns this authenticated unit, its durable job store and worker.
export async function queueDemoBrochure(unit, { signal } = {}) {
  const brochure = await prepareBrochure({
    path: '/srv/knowledge-demo/input/demo-products.pdf',
    outputDir: '/srv/knowledge-demo/private/prepared-api-demo',
    batchPages: 4,
    python: '/srv/knowledge-demo/private/python/bin/python',
    signal,
  });
  return importBrochure({
    unit,
    directory: brochure.directory,
    python: '/srv/knowledge-demo/private/python/bin/python',
    signal,
    onProgress: ({ completed, total }) => {
      process.stdout.write(`${completed}/${total} excerpts queued\n`);
    },
  });
}

export async function inspectDemoBrochure(unit, { signal } = {}) {
  return brochureStatus({
    unit,
    directory: '/srv/knowledge-demo/private/prepared-api-demo',
    python: '/srv/knowledge-demo/private/python/bin/python',
    signal,
  });
}

// Optional lower-level inspection; call after preparing the directory.
export async function readDemoExcerpt() {
  const verified = await verifyBrochure({
    directory: '/srv/knowledge-demo/private/prepared-api-demo',
    python: '/srv/knowledge-demo/private/python/bin/python',
  });
  return readBrochurePart({ brochure: verified, index: 0 });
  // { filename, media_type, bytes, document_origin }; no upload is queued.
}
```

`readBrochurePart` uses a zero-based index and accepts only a live, frozen receipt returned by `prepareBrochure` or `verifyBrochure`. A serialized object is not a trusted receipt. Returned `document_origin` contains the original filename, SHA-256, byte count, total pages, and one-based `start_page`/`end_page`. The importer passes this verified metadata through the host-only second argument to `unit.upload`; upload request bodies cannot establish page provenance.

## Coverage, understanding and approval

These states answer different questions:

| Result                                           | What it establishes                                                                                                                        |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------ |
| Prepared manifest `coverage.complete`            | Every physical page belongs to exactly one bounded excerpt; no missing or overlapping ranges.                                              |
| Import `all_parts_imported`                      | All submitted excerpt sources are active in intake. This does not mean their jobs succeeded.                                               |
| Status `all_pages_inspected` / `pages_inspected` | The parser has reported every physical PDF page, including pages with no readable text.                                                    |
| Status `pages_with_text` / `pages_missing_text`  | Which physical pages have nonempty embedded text or OCR text. OCR may still contain recognition errors.                                    |
| Status `visual_review_pending_pages`             | Pages with unresolved visual content; extracted text alone does not explain drawings, finishes, dimensions in images, or product grouping. |
| Candidate facts                                  | Extracted claims awaiting human review; candidates do not become reusable confirmed knowledge automatically.                               |
| Current consumer export                          | Facts that pass the existing confirmation, conflict and source-validity rules.                                                             |

The brochure status report always retains `requires_confirmation: true`; it is a coverage report, not a blanket approval of the document. Inspect `failed_parts`, per-part warnings and missing processors, and `unassigned_parts` before deciding what to process or review next. An imported or completed job can still contain a partial parse.

### Original pages and printed pages

Evidence locators use the original PDF's one-based physical page number. `excerpt_page` retains the position inside the smaller PDF. For example, the first page of an excerpt covering original pages 21–24 has `page: 21` and `excerpt_page: 1`.

A printed page number inside the artwork may differ from the physical PDF index. A landscape PDF page may contain two printed pages, a facing-page spread, or several product panels. Do not translate printed page numbers into evidence locators without checking the original. Text and page-vision segments remain separate, with IDs such as `p21` and `p21-vision` when present.

### Multiple brands and products

Brochure import starts in intake without assigning the whole catalog to a company or product. The ordinary classifier may propose or associate an unambiguous registered identity; ambiguous material requires operator assignment. Owning an uploaded catalog does not by itself establish manufacturer, supplier, brand ownership, certification scope, or product applicability.

Use source inspection and registered entities to assign appropriate segments. Page-level `segment_ids` restrict evidence to selected pages; a page can still contain several products. Human review must check which model, variant, size, material or price each statement belongs to. A segment selection is not product-level cropping or layout-aware item separation. Existing assignment scopes are immutable; follow the source lifecycle workflow when a different scope is needed. New page-vision segments are not silently added to an existing scope.

## Limits, retries and version changes

| Preparation boundary   | Limit or behavior                                                                                                          |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| Original PDF           | 128 MiB; 1–1,000 pages; regular, unencrypted local file.                                                                   |
| Excerpt                | At most 25 MiB; default 8 pages, configurable 1–20. Oversized batches split further.                                       |
| Oversized single page  | Explicit `BROCHURE_PAGE_TOO_LARGE`; no complete manifest is published.                                                     |
| Original plus excerpts | At most 512 MiB combined.                                                                                                  |
| Processor wall time    | 120 seconds by default; preparation/verification API accepts 100–180,000 ms.                                               |
| Prepared storage       | New directory, mode 0700; files mode 0600. Existing data is never overwritten.                                             |
| Verification           | Original hash and size, complete ranges, actual excerpt hashes, and deterministic regeneration from the original snapshot. |
| Serializer version     | Recorded PyMuPDF version and serialization policy must match; otherwise `BROCHURE_SERIALIZER_CHANGED`.                     |

If preparation fails or is cancelled, its private incomplete directory remains available for host inspection. A complete manifest is written only after all excerpts are prepared. Choose a new destination when preparing again; the helper does not overwrite or clean up existing files.

If import stops after some excerpts have been queued, repeat the same `import` command with the same actor, enterprise, database and prepared files. Stable per-excerpt request identities reuse the existing receipts and continue the remaining submission. Repeating import does not automatically retry failed or cancelled processing jobs: inspect `requires_attention` and use the existing job retry/reparse controls. A retired source remains withdrawn; retrying the import does not reactivate it.

Changing the original filename, original bytes, page ranges or serialized excerpt bytes can create a new source identity. After a serializer upgrade, prepare a new directory from the original snapshot or retained original using the current runtime. These new imports do not automatically retire old sources or resolve conflicting versions. Review and withdraw superseded sources explicitly before relying on the current consumer export. Preserve the original filename when retaining the same logical source name matters.

Installing a missing OCR language or changing OCR settings requires explicit reparsing of an existing source. Retrying a processing job normally reuses its original arguments and cached parse; use the workbench's reparse action or the documented `reparse: true` job flow in [STANDALONE-UNIT.md](STANDALONE-UNIT.md).

## Deployment boundary

The existing Dockerfile copies `agent/` and `unit/`, so the image includes this CLI. Its OCR installation includes English and Simplified Chinese. Keep inputs, prepared files and the SQLite database in private persistent host storage or explicitly configured private mounts; the default Compose volume does not mount arbitrary host input paths. The brochure command must use container-visible paths when run inside a container.

Docker build/run and production model/library integration have not been established by these local brochure tests. See [HUB.md](HUB.md) for deployment and backup operations and the current verification record for checks actually executed.

Back up the complete prepared directories as well as SQLite. The database stores imported excerpts and original-document metadata; the complete original snapshot and preparation manifest live in those directories. A database-only restore retains excerpt evidence but cannot verify the original snapshot or resume this import workflow without its prepared files and matching serializer runtime.
