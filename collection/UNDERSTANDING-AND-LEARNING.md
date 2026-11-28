# Understanding and learning in the independent knowledge unit

This guide describes the integrated P3–P5 behavior of `@buyersite/knowledge-unit` **0.4.0**: bounded multimodal interpretation, entity-specific learning goals, an evidence-bearing relationship graph, and persistent interviews. The service keeps its own database, worker, private HTTP API, and management UI. It can run independently of Astro and the public Buyersite build.

The runtime requires Node.js 24 or later and uses built-in `node:sqlite`; it has no npm runtime dependencies. Plain-text parsing needs only Node. PDF, DOCX, XLSX, and local image processing additionally need the Python dependencies in [agent/requirements.txt](agent/requirements.txt); OCR needs Tesseract and the appropriate installed language data. Semantic extraction, speech recognition, and visual interpretation require explicitly configured providers. See [STANDALONE-UNIT.md](STANDALONE-UNIT.md) for deployment, authentication, scheduling, and persistence.

From the repository root, after supplying host configuration:

```sh
npm --prefix collection start
```

This starts HTTP and a worker. `npm --prefix collection run serve` and `npm --prefix collection run worker` run them separately against the same private database and enterprise configuration. Worker-only mode does not need HTTP access tokens. Copy the entire `collection/` directory when deploying it separately; its modules and UI assets use relative paths. Package version `0.4.0` is separate from the `/v1` route namespace and individual response schema versions.

## 1. Authority and the processing path

Material is parsed into located evidence, assigned to a registered company or product, and extracted into **candidate** facts. Human confirmation or correction controls whether facts become reusable knowledge. A library document's verified status, a model confidence score, a successful diagnostic, and an interview answer do not confirm a fact.

The authenticated host supplies the enterprise, actor, provider, library adapter, and database path. Request bodies cannot override those settings. HTTP roles are:

| Role       | Relevant P3–P5 access                                                                                                                  |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `viewer`   | Read profiles, source evidence, knowledge, graph views, diagnostics, evaluation reports, and job status.                               |
| `operator` | Viewer access plus entity/profile changes, uploads, source assignment, jobs, graph proposals, and that actor's interviews.             |
| `reviewer` | Operator access plus fact and relationship review and audit reads. Reviewer status does not grant access to another actor's interview. |

`GET /v1/knowledge` is a management view that includes candidates and historical evidence. Downstream consumers should use `GET /v1/knowledge/export`, which excludes unconfirmed, disputed, stale, or freshness-blocked facts. Check `ready`, `blocked_reasons`, and the current version as well as the facts. The default graph view applies its own current-evidence filter. Management history and interview memory are not substitutes for consumer export.

### HTTP examples

The examples below use two client-only shell variables: `KI_API_ORIGIN`, such as `http://127.0.0.1:4318`, and `KI_CLIENT_TOKEN`, populated through your deployment's credential mechanism. These are example client variables, not additional server configuration keys. Use an operator credential for operations and an authorized reviewer credential for review requests. No credential values are included here.

```sh
ki_get() {
  curl --fail-with-body --silent --show-error \
    --header "Authorization: Bearer ${KI_CLIENT_TOKEN}" \
    "${KI_API_ORIGIN}$1"
}

ki_post() {
  curl --fail-with-body --silent --show-error \
    --header "Authorization: Bearer ${KI_CLIENT_TOKEN}" \
    --header 'Content-Type: application/json' \
    --request POST --data-binary @- "${KI_API_ORIGIN}$1"
}
```

Successful API responses wrap their payload in `{ "ok": true, "data": ... }`. Use actual IDs, immutable source revisions, question IDs, and current versions from responses wherever an example says `REPLACE_...`. Use a unique `request_id` for a new operation and reuse it only when retrying the identical operation. The discovery contract is available at `GET /v1/openapi.json`.

## 2. Per-entity learning profiles

Profiles define the required fields, their priorities, concrete follow-up questions, reasons, and requested materials. They are saved with the entity and resolved again for each assessment and extraction. Changing a profile changes the learning objective; it does not delete previously collected facts or confirm outstanding candidates.

| Profile                 | Scope                                                                                                                                                                           |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `company.overview`      | Enterprise and legal names, business scope, locations, and cooperation model. Default for companies.                                                                            |
| `company.manufacturing` | Overview plus explicitly manufactured and supplied products, manufacturing processes, facilities, capacity, quality control, certification declarations, and capability limits. |
| `product.core`          | Model, name, material, specifications, minimum order quantity, and lead time. Default for products.                                                                             |
| `product.commercial`    | Core information plus price terms, payment, packaging, sample policy, and customization.                                                                                        |
| `product.application`   | Core information plus applications, compatibility, operating conditions, installation/maintenance, and product certification declarations.                                      |

Manufacturing and supply are separate fields. Their questions ask for specific model/product IDs, versions, responsible production stages, outsourced or purchased parts, and supply conditions. A catalog entry is not evidence that an enterprise manufactures the entire product. Certification questions request the holder, covered scope, reference number, and dates; the system does not infer certificate validity or coverage from a name or logo.

```sh
ki_get '/v1/profiles?type=company'

ki_post '/v1/entities' <<'JSON'
{
  "entity": { "type": "company", "id": "factory-a", "label": "Example Works" },
  "aliases": ["Example Factory"],
  "profile_id": "company.manufacturing"
}
JSON

ki_post '/v1/entities' <<'JSON'
{
  "entity": { "type": "product", "id": "A1", "label": "A1 housing" },
  "profile_id": "product.application"
}
JSON

ki_get '/v1/questions?entity=product%3AA1&limit=100&offset=0'
```

A company profile cannot be assigned to a product; this returns `PROFILE_ENTITY_MISMATCH` without first saving the incompatible entity change. Registry aliases are explicit identity hints. They help matching and extraction but are not independent product facts. A host integrating `createKnowledgeUnit` can supply custom requirements, including a per-entity requirements function, instead of the built-in profiles. See [unit/taxonomy.mjs](unit/taxonomy.mjs) and [unit/index.mjs](unit/index.mjs).

## 3. Assigning evidence regions to the correct product

A multi-product source should enter the intake area **without an entity assignment**. Let its parse job finish, inspect its actual segment IDs, and then assign the relevant segments to each product. This prevents a whole brochure from being sent indiscriminately to each product's extractor.

1. Upload the original with `POST /v1/uploads`; supply `filename`, `media_type`, base64 bytes, and `request_id`, and omit `entity` for intake.
2. Inspect the queued job through `GET /v1/jobs` and wait for parsing to finish.
3. Read `GET /v1/source?source_id=...&revision=...` without `entity` to inspect intake evidence. For an already registered association, include its entity key.
4. Submit an exact source version, registered entity, and the existing unique `segment_ids` to `POST /v1/source/assign`. Assignment enqueues scoped extraction.

For example, after confirming that the returned PDF parse actually contains `p1` and `p1-vision`:

```sh
ki_post '/v1/source/assign' <<'JSON'
{
  "source_id": "REPLACE_SOURCE_ID",
  "revision": "REPLACE_SOURCE_REVISION",
  "entity": { "type": "product", "id": "A1" },
  "segment_ids": ["p1", "p1-vision"]
}
JSON
```

The limit is 1,000 existing, unique segments per explicit selection. The scope is a selection of parsed segments, not an arbitrary crop drawn on an image. If two products share one inseparable segment, provide a smaller source or readable excerpt rather than assuming the parser has isolated their content.

An association's scope is immutable. A repeated assignment may preserve the same scope, but changing a whole-source association into a partial one, changing selected IDs, or expanding the selection returns `SEGMENT_SCOPE_LOCKED`. Retire the affected source and upload a new source to make a different assignment. Uploading with `entity` already creates a whole-source association, so make the intake choice before uploading mixed-product material.

**Configure processors and finish parsing before freezing a scoped assignment.** Selecting `p1` while page vision is unavailable does not automatically select a later-created `p1-vision`. Reparse can add evidence, but it cannot expand an existing immutable `segment_ids` selection. To include that new region in a changed scope, retire and upload a new source. Retrying or reopening the UI does not override this boundary.

The underlying extraction receives only the assigned segments and validates every quotation against that selection. Original page/line positions, source revision, hash, parse ID, segment ID, and extraction method remain attached to the evidence. See [unit/index.mjs](unit/index.mjs), [unit/state.mjs](unit/state.mjs), and [agent/index.mjs](agent/index.mjs).

## 4. Multimodal interpretation and explicit limits

### PDF brochures and image-bearing pages

Embedded text and OCR remain separately located evidence. Page metadata identifies text, raster images, and drawings, retaining bounded region rectangles. Pages with visual content, or without embedded text, can be rendered and sent to the configured page-vision hook. Text-only pages do not require a visual call.

The existing `pN` text/OCR segment IDs are preserved. A visual description adds `pN-vision` with the original page, `region_id: "page:N"`, and related text-segment IDs. Descriptions retain observations and uncertainty notes. Rendered PNG bytes are transient processor input; they are not stored in the parsed evidence record. The original source remains preserved separately.

| Boundary               | Current implementation                                                                                                                                                                    |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Original source        | 1 byte–25 MiB.                                                                                                                                                                            |
| PDF length             | At most 80 pages; split larger documents.                                                                                                                                                 |
| Parsed text            | At most 250,000 characters and 10,000 stored segments.                                                                                                                                    |
| Local PDF processing   | 155-second subprocess watchdog; OCR starts no new work after its 115-second budget, individual OCR calls are bounded to 20 seconds, and PDF raster work is limited to 350 million pixels. |
| Page-vision selection  | Default 8 attempted pages; configurable from 0 to 20.                                                                                                                                     |
| Page-vision time       | Default 120,000 ms; configurable from 1,000 to 180,000 ms. This is an additional visual-stage budget, not a promised end-to-end completion time.                                          |
| Page image             | PNG, approximately 1,600 pixels on its longest edge, at most 2 MiB; a render subprocess gets at most 30 seconds within the remaining visual budget.                                       |
| Page metadata          | At most 128 entries in each page's text-block, image-region, and drawing-region list. Full extracted page text is retained independently of the layout-list cap.                          |
| Visual output per page | At most 20,000 characters, 50 observations of up to 2,000 characters, and 20 uncertainty notes of up to 1,000 characters.                                                                 |

Unavailable, failed, uncertain, and budget-skipped pages remain explicit incomplete/partial states with page-specific information. Read `parsed.status`, `warnings`, `missing_processors`, and page `visual_status`; successful text extraction does not establish that all graphics were understood. Small diagram labels, dense engineering drawings, hidden specifications, material composition, capacity, and certification validity still require suitable supporting evidence and review.

### Speech and terminology

The included ASR provider accepts recordings up to **25,000,000 bytes**, which is slightly smaller than the general 25 MiB source limit. It accepts at most 10,000 returned transcript segments and 250,000 transcript characters. Codec and response-format support depend on the selected service/model; no local ASR model is bundled.

`json` is the default response format. `verbose_json` can request `segment` and/or `word` timestamps. `diarized_json` requests automatic chunking and omits the unsupported glossary prompt. The adapter preserves speaker labels and timestamps only when the provider actually returns them; it does not infer real-world speaker identity. Untimed text stays located to the recording and retains the `TRANSCRIPT_UNTIMED` limitation. Invalid time ranges are rejected rather than replaced with invented timestamps.

Language and glossary hints come from the host. They can help terminology recognition but do not authorize a model to infer an omitted unit, number, version, or product identity. The included provider's request timeout defaults to 90 seconds, and semantic extraction has a separate 120-second default total budget across batches. Host code may configure these constructor limits; `unit/config.mjs` does not expose timeout environment variables for them. See [agent/parse.mjs](agent/parse.mjs), [agent/parse_document.py](agent/parse_document.py), and [agent/provider.mjs](agent/provider.mjs).

## 5. Host configuration

These are the environment variables consumed by [unit/config.mjs](unit/config.mjs). Load them through the process manager or an explicit environment-file mechanism; the application does not automatically discover secrets from uploaded documents or a browser request.

| Variables                                              | Meaning and defaults                                                                                                                                         |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `KI_ENTERPRISE_ID`, `KI_DATABASE_PATH`                 | Required enterprise ID and private persistent SQLite file.                                                                                                   |
| `KI_TOKENS_FILE` / `KI_ACCESS_TOKENS`                  | HTTP credential array from a private JSON file or JSON environment value. Token entries contain `token`, `actorId`, and `role`; values are deployment-owned. |
| `KI_HOST`, `KI_PORT`, `KI_PUBLIC_ORIGIN`               | Bind address defaults to `127.0.0.1`, port to `4318`; configure the exact external HTTPS origin when using a reverse proxy.                                  |
| `KI_WORKER_ACTOR_ID`                                   | Worker audit actor, default `knowledge-worker`.                                                                                                              |
| `KI_LIBRARY_ORIGIN`, `KI_LIBRARY_TOKEN`                | Explicit enterprise-library connection; the origin must be HTTPS or loopback HTTP.                                                                           |
| `KI_SYNC_INTERVAL_MS`, `KI_FRESHNESS_MS`               | Defaults 60,000 and 300,000 ms; each accepts 1,000–86,400,000 ms.                                                                                            |
| `KI_LEASE_MS`, `KI_POLL_MS`                            | Defaults 60,000 and 1,000 ms; ranges 1,000–600,000 and 100–60,000 ms.                                                                                        |
| `KI_MODEL`, `KI_OPENAI_API_KEY`                        | Configure both or neither. No extraction model or key is assumed.                                                                                            |
| `KI_VISION_MODEL`, `KI_TRANSCRIPTION_MODEL`            | Optional explicit models for visual interpretation and ASR.                                                                                                  |
| `KI_PYTHON`, `KI_OCR_LANGUAGE`                         | Python executable override; OCR language defaults to `eng`. Setting `chi_sim+eng` requires those Tesseract language packs to be installed.                   |
| `KI_LANGUAGE`, `KI_GLOSSARY_FILE`                      | Optional two-letter language code and JSON array of at most 100 terminology hints, each at most 100 characters.                                              |
| `KI_TRANSCRIPTION_FORMAT`                              | `json`, `verbose_json`, or `diarized_json`; default `json`.                                                                                                  |
| `KI_TRANSCRIPTION_TIMESTAMPS`                          | Comma-separated `segment` and/or `word`; requires `verbose_json`.                                                                                            |
| `KI_PAGE_VISION_MAX_PAGES`, `KI_PAGE_VISION_BUDGET_MS` | Visual-stage page and time budgets described above. A page limit of `0` disables attempted visual review and leaves affected pages explicitly incomplete.    |
| `KI_PRICING_FILE`                                      | Optional model-keyed JSON rate map. No prices or currencies are assumed.                                                                                     |

Configuration JSON files are limited to 256 KiB. Pricing entries require an uppercase three-letter currency and may supply `input_per_million`, `output_per_million`, `cached_input_per_million`, `input_audio_per_million`, `input_text_per_million`, and/or `audio_per_minute`. Every rate must be finite and nonnegative. Populate rates for the exact configured model IDs using your deployment's pricing source; this guide supplies no invented rates.

## 6. Diagnostics, usage, and evaluation

### Request explicit diagnostic jobs

```sh
ki_post '/v1/jobs' <<'JSON'
{
  "kind": "diagnose",
  "args": { "verifyCapabilities": false },
  "request_id": "diagnose-readiness-001"
}
JSON

ki_get '/v1/jobs'
ki_get '/v1/diagnostics'
```

The diagnostics response has a `null` report until a diagnostic job has actually run. Starting a server or reading the report does not prove connectivity. Report fields distinguish `configured`, `reachable`, `capability_verified`, `verification`, and `verification_scope`.

| Check                      | What it establishes                                                                                                                                                                                                                                  |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Python/dependency probe    | The diagnostic worker executed, dependencies imported, and OCR language inventory could be queried. This does not measure document or OCR accuracy.                                                                                                  |
| Default model checks       | Configured models and metadata endpoints are reachable where the adapter can check them. Metadata reachability does not verify inference.                                                                                                            |
| `verifyCapabilities: true` | Bounded synthetic calls exercise the extraction schema, a small red image, and a silent audio file for the configured modalities. Read each check's exact scope. Silent audio acceptance does not measure speech recognition or diarization quality. |
| Library check              | The authenticated, tenant-scoped listing can be read. It does not download every original or establish end-to-end document processing quality.                                                                                                       |

To request the synthetic calls explicitly, enqueue another diagnostic job with `"verifyCapabilities": true` and a new request ID. Those calls may incur provider charges. A library diagnostic can reconcile availability metadata and suspend dependent sources after an access failure. A successful listing alone does not re-read originals or make an expired library synchronization fresh.

### Usage and cost estimates

Provider telemetry records invocation IDs, operation/model identifiers, timing, returned usage, outcome/error information, and an optional estimated cost. It does not store request headers, prompts, source text, audio, or images in invocation events. The unit persists deduplicated observations at guarded source/job checkpoints and returns a recent invocation window plus model/currency aggregates through diagnostics.

A cost is `null` unless both compatible reported usage and complete applicable host rates are available. Cached-input or mixed audio/text usage needs its corresponding rates; missing pieces are not treated as zero. Seconds-based audio estimates use reported seconds and the configured per-minute rate. Estimates are based on reported usage and host rates, not provider billing reconciliation. Abrupt termination, cancellation, or a custom provider exceeding the checkpoint window can omit events. Read the returned telemetry scope and unpriced invocation counts before interpreting an aggregate as spend.

### Run the correct kind of evaluation

```sh
ki_post '/v1/jobs' <<'JSON'
{
  "kind": "evaluate",
  "args": { "mode": "fixture" },
  "request_id": "evaluate-fixture-001"
}
JSON

ki_get '/v1/evaluation'
```

`fixture` uses the bundled deterministic extractor and synthetic labeled text. It validates pipeline behavior, conditions/units, evidence validation, and abstention against those examples. Its result is not a measurement of a live model's accuracy. The evaluation endpoint is `null` until a job completes.

An explicitly configured model can be exercised with a separate job:

```sh
ki_post '/v1/jobs' <<'JSON'
{
  "kind": "evaluate",
  "args": { "mode": "configured_provider" },
  "request_id": "evaluate-configured-001"
}
JSON
```

This mode actually calls the server's configured extractor and may incur costs. Reports include a dataset version, per-example errors and latency, exact-match rate, precision, recall, and evidence validity. Matching compares normalized field/value strings; equivalent paraphrases can score as misses. Neither mode evaluates actual PDF diagrams, speech recordings, production-library access, or customer-document quality.

For private labeled **text** datasets, use the local evaluation CLI or the exported evaluation API:

```sh
node collection/unit/evaluate-cli.mjs --mode fixture
node collection/unit/evaluate-cli.mjs --mode configured_provider \
  --fixtures /private/acceptance/labelled-text.json \
  --output /private/acceptance/text-report.json
```

A custom dataset is an array of 1–50 records containing `id`, `entity`, `text`, and `expected: [{ "field": "product.material", "value": "..." }]`. The CLI limits its JSON file to 5 MiB; each text example is limited to 100,000 characters and 100 expected facts. CLI configured-provider mode reads `KI_MODEL` and `KI_OPENAI_API_KEY`; it does not load every standalone service setting. HTTP jobs use the bundled dataset; arbitrary fixture arrays in job arguments do not replace it. See [unit/evaluation.mjs](unit/evaluation.mjs), [unit/evaluate-cli.mjs](unit/evaluate-cli.mjs), and [agent/diagnostics.mjs](agent/diagnostics.mjs).

## 7. Evidence-bearing relationships

The graph is a SQLite relationship ledger and a current projection of core facts. It does not require a graph database. Company and product IDs remain the primary registered identities. Material, process, facility, certification, application, and capability nodes represent **whole statements**, including qualifications, exclusions, and versions.

Confirmed, current, undisputed fields can produce `origin: "derived"` edges. For example, a material statement describing only a standard-version housing remains that complete statement; it does not become an unqualified material assertion for every variant. A `reports_certification` edge records the supported declaration, not certificate validity. Manufacturing and supply links between primary entities are never inferred automatically from catalogs or unrelated fields.

```sh
ki_get '/v1/graph/predicates'
ki_get '/v1/graph?entity=product%3AA1&limit=100&offset=0'
ki_get '/v1/graph?entity=product%3AA1&includeCandidates=true&includeHistory=true&limit=100&offset=0'
```

Default reads contain only usable relationships. `includeCandidates=true` exposes current human/model proposals; it does not restore stale or disputed derived assertions. `includeHistory=true` includes rejected, withdrawn, and blocked records with `blocked_reasons`, `usable`, current evidence, and original `evidence_snapshot`. Persisted manual edges additionally expose `endpoint_snapshot` in history. Current endpoint labels follow entity renames while IDs and original snapshots remain stable.

HTTP pages contain up to 100 edges; the direct graph module accepts up to 200. `offset` is bounded to 5,000. Read `total`, `has_more`, and `next_offset`; do not assume the first page is complete. A global read scans a window of at most 50 registered entities and may return `next_entity_offset`. `truncated` and `scan_truncated` signal incomplete scope or bounded scanning; narrow to one entity when necessary. Boolean query values must be exactly `true` or `false`.

The semantic `version` covers the selected graph view, current edge evidence and status, entity labels, source generations, and truncation metadata. It is shared across pages of the same view and excludes `generated_at`. A changed version does not replace checking `usable` and scope; a bounded result must not be presented as the complete enterprise graph.

### Propose and review a relationship

A descriptor proposal must cite an actual core fact from its subject. Its `object.label` must equal the complete cited fact value; substitute the exact value from your knowledge response in this example:

```sh
ki_post '/v1/graph/propose' <<'JSON'
{
  "subject": { "type": "product", "id": "A1" },
  "predicate": "describes_material",
  "object": { "type": "material", "label": "304 stainless steel; standard housing version only." },
  "evidence": [{ "entity": { "type": "product", "id": "A1" }, "fact_id": "REPLACE_FACT_ID" }],
  "origin": "human",
  "reason": "Preserve the full material statement and its version limitation.",
  "request_id": "graph-material-001"
}
JSON
```

Proposals always start as candidates, including `origin: "model"`. Supply one to eight unique evidence references. To propose `manufactures` or `supplies_product`, use a registered company as `subject` and a registered product as `object`. Evidence must come from the corresponding explicit relationship field naming the other endpoint: `company.manufactured_products` / `product.manufacturer`, or `company.supplied_products` / `product.supplier`. The preserved `statements` and reviewer decision remain essential for interpreting partial manufacturing and supply conditions.

Using an authorized reviewer credential:

```sh
ki_post '/v1/graph/review' <<'JSON'
{
  "id": "REPLACE_RELATION_ID",
  "action": "confirm",
  "reason": "Checked the original evidence and the stated version and scope.",
  "request_id": "graph-review-001"
}
JSON
```

`confirm` requires current, confirmed, undisputed supporting facts. `reject` closes a candidate; `withdraw` removes an interpretation without needing to retire otherwise sound core evidence. Every review needs a reason. Closed relations cannot be silently reconfirmed; propose a new relation when appropriate. Derived edges are governed by their core facts and cannot be reviewed as manual graph proposals.

Evidence is revalidated during guarded synchronous transactions and on reads. Retirement, replacement, revoked access, conflicts, or expired library freshness remove affected relationships from consumers while preserving history. The graph is not a semantic theorem prover: explicit relation fields and human review are still needed to assess whether the statement supports the proposed interpretation. See [unit/graph.mjs](unit/graph.mjs).

## 8. Persistent, actor-owned interviews

Interviews ask concrete questions from the current assessment. Selection considers conflicts, unavailable sources, identity, prerequisite fields, requested materials, selected goals, corrections, and explicit actor preferences. It does not promote arbitrary conversation text into authority.

```sh
ki_post '/v1/interviews' <<'JSON'
{
  "entity": { "type": "product", "id": "A1" },
  "goal_fields": ["product.material", "product.specifications"],
  "request_id": "interview-a1-001"
}
JSON
```

`goal_fields` contains at most 32 entity-scoped fields and influences prioritization; it does not discard other requirements or relax completeness. The returned session contains its ID, actor, optimistic `version`, current question, readiness snapshot, pending job information, and review requirements.

| State            | Meaning and next action                                                                                                                                                           |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `waiting_answer` | Show the exact `current_question`, its `why`, requested materials, and selection explanation; accept a response to that question.                                                 |
| `processing`     | An answer is being delivered or its extraction job is queued/running/retrying. Inspect the job and advance after progress.                                                        |
| `waiting_review` | Candidate information needs an explicit reviewer decision through the fact-review API.                                                                                            |
| `paused`         | The user deferred/paused, a job failed or was cancelled, unchanged information exhausted the clarification budget, or unresolved material is still required. Resume deliberately. |
| `completed`      | The assessment was ready at the last evaluation: no remaining questions, deferred fields, pending sources, or unverified candidates.                                              |

GET reads do not advance a session. Responses identify `readiness_is_snapshot` and `evaluated_at`; a previously completed interview can become unresolved after new evidence or a source change. Call `/v1/interview/advance` after jobs or reviews, using the latest version. Call `/v1/interview/resume` for a paused session; `advance` does not override a pause.

```sh
ki_get '/v1/interviews?entity=product%3AA1'
ki_get '/v1/interview?session_id=REPLACE_SESSION_ID'

ki_post '/v1/interview/reply' <<'JSON'
{
  "session_id": "REPLACE_SESSION_ID",
  "expected_version": 1,
  "question_id": "REPLACE_CURRENT_QUESTION_ID",
  "text": "304 stainless steel; standard housing version only.",
  "request_id": "interview-answer-001"
}
JSON
```

The example answer assumes the displayed question asks about material. Answer the actual question and replace `expected_version` with the version just read; do not reuse a fixed version across mutations. Replies accept at most 20,000 characters. A stale session version or a question whose evidence/signature changed is rejected. Repeating the same reply request ID with identical content recovers the existing operation; different content under the same ID is rejected.

Before delivery, the interview saves the raw answer, displayed question context, and a stable ingestion request ID in a transactional outbox. On retry or restart, it recovers delivery through the same idempotent ingestion path. The displayed question is retained as untrusted interpretation context even if the original question later closes; it is never source evidence. Delivery creates an upload/extraction job. The answer cannot confirm itself, regardless of instructions embedded in its text.

When the job succeeds, advance with the current version:

```sh
ki_post '/v1/interview/advance' <<'JSON'
{ "session_id": "REPLACE_SESSION_ID", "expected_version": 3 }
JSON
```

If the state becomes `waiting_review`, an authorized reviewer uses the ordinary `/v1/review` endpoint for the indicated fact IDs. The owner then advances again. A higher HTTP role does not let that reviewer read or mutate another actor's interview: session, turn, request, and strategy lookups are scoped to both enterprise and actor. Different actors may use the same client request ID without sharing sessions. Ingested answer sources, candidate facts, and reviewed company/product knowledge enter the enterprise-wide review workspace under its existing read permissions. Session ownership applies to interview records and preferences.

### Deferral and interview preferences

Exact supported short answers such as `暂时不知道` defer rather than become a business fact. Resume restores the corresponding deferred question. An unchanged unresolved question gets an initial question and at most one clarification before pausing for new material; the service does not loop indefinitely.

```sh
ki_post '/v1/interview/feedback' <<'JSON'
{
  "session_id": "REPLACE_SESSION_ID",
  "expected_version": 4,
  "field": "product.specifications",
  "outcome": "prioritize",
  "reason": "We have the specification sheet available now."
}
JSON
```

Feedback outcomes are `prioritize`, `later`, `clear`, `helpful`, and `not_helpful`. They affect ordering, a field's evidence-specific deferral, or a material-first wording preference. `clear` removes that field's stored preference. A `later` deferral persists until cleared or the underlying evidence/question signature changes. These preferences are actor-owned and persist across sessions for the entity. They never confirm facts, hide unresolved completeness, or change permissions. Pause/resume use the same session/version envelope; pause may include a reason. See [unit/interview.mjs](unit/interview.mjs).

## 9. What the system learns and remembers

`GET /v1/interview/memory?session_id=...` exposes distinct layers rather than a single blended prompt history:

| Layer         | Authority and behavior                                                                                                                                                     |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `confirmed`   | Read-only, current confirmed and undisputed facts. Invalid sources and freshness-blocked library knowledge are excluded.                                                   |
| `corrections` | Explicit reviewer correction examples, with source/conflict/freshness filtering. A prior correction can help terminology, but cannot overwrite new contradictory evidence. |
| `aliases`     | Explicit entity-registry identity hints. They are not inferred from casual conversation.                                                                                   |
| `interview`   | Unverified dialogue and retained source/question references. These turns do not confirm facts or enter consumer export.                                                    |
| `strategy`    | Actor-owned goals, preferences, and structured feedback that influence how the next question is selected.                                                                  |

The memory view is bounded: up to 40 confirmed facts, 20 correction examples, 30 aliases, 30 recent dialogue turns, and 30 recent feedback records, with truncation indicators where provided. The durable interview can retain more turns, up to its session limit; a bounded memory view is not the entire transcript.

The next extraction receives scoped confirmed knowledge, correction examples, registry hints, and, when applicable, the saved question context for a brief answer. Source quotations must still come from the new source's actual assigned segments. Learning here means reusable reviewed knowledge and persistent interaction preferences, not model-weight training or permission for a model to approve its own output. See [unit/learning-memory.mjs](unit/learning-memory.mjs) and [agent/goals.mjs](agent/goals.mjs).

## 10. Production acceptance still required

This guide documents implemented behavior; it makes no claim that a production library session or live semantic, speech, or vision model has been accepted. Deterministic evaluation fixtures and mocked transport tests establish reproducible contracts, not customer-document accuracy.

Deployment acceptance should use authorized library documents and representative labeled material: Chinese and multilingual scans, dense brochures, multi-product pages, actual recordings, explicit corrections, conflicts, and source withdrawal. Confirm installed OCR languages, selected model/format compatibility, evidence locations, pagination/truncation handling, and the distinction between configuration, reachability, and validated capability.

Unsupported formats and unresolved parser warnings still require conversion, smaller excerpts, better scans, or supplementary material. Diagram semantics, fine print, audio quality, speaker identity, invisible product properties, certificate validity, and contractual manufacturing/supply scope retain the limits described above. No diagnostic or graph edge removes the need for source-aware human review.

The service does not publish a site, merge changes into a public release, or make procurement decisions. Production hosting, credentials, provider billing reconciliation, backup/restore, and deployment-specific access controls remain host responsibilities. Keep originals, SQLite/WAL files, private evaluation fixtures, and reports outside public web directories.
