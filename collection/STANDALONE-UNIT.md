# Independent enterprise knowledge unit

The knowledge unit runs as its own private service. It collects enterprise material, preserves original evidence, proposes company and product knowledge, records human reviews and corrections, and asks for missing or conflicting information. Its database, worker, HTTP API, and Chinese management UI have independent lifecycles. The site builder can consume approved knowledge through the read-only client.

Version 0.6 retains the local P0–P2 service and P3–P5 document understanding, evidence relationships, and durable interviews. The [P3–P5 guide](UNDERSTANDING-AND-LEARNING.md), [knowledge hub guide](HUB.md), and [long-brochure guide](BROCHURES.md) document their workflows and limits. Local real-document acceptance has exercised Chinese OCR and long PDF intake; production library authorization, real model responses, container operation, and deployment-specific OCR quality still require acceptance. A configured capability is not proof that its remote service is reachable.

| Priority | Implemented scope                                                                                                                                                                                                                                                                         | Main entry points                                                                          |
| -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| P0       | Standalone HTTP service; host-bound identity and roles; uploads; automatic discovery of new/changed library documents; entity registry, aliases, and conservative recognition/classification; durable jobs, retries, cancellation, restart recovery, and lease fencing                    | `unit/cli.mjs`, `unit/server.mjs`, `unit/jobs.mjs`, `unit/worker.mjs`, `unit/classify.mjs` |
| P1       | Learning plans and freshness-aware learning; reusable corrections; in-app missing/conflict follow-up and conversation; supplemental material relationships; source lifecycle, retirement, and library reconciliation; recurring synchronization                                           | `unit/index.mjs`, `unit/state.mjs`, `unit/planner.mjs`, `agent/`                           |
| P2       | Chinese desktop/mobile workbench; source and evidence inspection; review/correction/answer/defer/resume flows; job and schedule controls; versioned consumer export, read-only client, Agent tool definitions, OpenAPI contract, deployment template, and reproducible browser acceptance | `unit/ui/`, `unit/client.mjs`, `unit/openapi.mjs`, `unit/ui-acceptance.mjs`                |

The older bounded `library-cycle` CLI remains available for existing integrations. The independent service adds the registry, scheduler, lifecycle management, and persistent workbench around the same evidence and review core.

## 1. Runtime and standalone layout

Use Node.js 24 with built-in `node:sqlite`. The independent JavaScript runtime uses Node built-ins and requires no npm runtime packages. Copy the entire `collection/` directory to preserve its internal relative imports and UI assets. Starting this service does not require Astro, the public site, React, or a site build.

```text
collection/
  agent/                  Evidence, parsers, review, and learning core
  unit/
    cli.mjs               start / serve / worker
    config.mjs            Host-owned runtime configuration
    server.mjs            Private HTTP API and UI server
    jobs.mjs              SQLite queue, leases, and schedules
    worker.mjs            Background task execution
    index.mjs             Knowledge service orchestration
    state.mjs             Entity registry, receipts, and conversation
    client.mjs            Read-only consumer and Agent tools
    openapi.mjs           Versioned HTTP contract
    ui/                   Static HTML, CSS, and JavaScript
    env.example           Deployment environment example
    buyersite-knowledge.service
```

Plain text parsing needs only Node. PDF, DOCX, XLSX, and local image processing use Python 3.10+ and the packages in [`agent/requirements.txt`](agent/requirements.txt). OCR also needs a system Tesseract installation and the relevant language packs. Audio transcription, semantic extraction, and image interpretation use explicitly configured model services.

For document parsing, create a persistent Python environment:

```sh
python3 -m venv /srv/buyersite-knowledge/python
/srv/buyersite-knowledge/python/bin/python -m pip install -r collection/agent/requirements.txt
```

Set `KI_PYTHON` to that environment's Python executable. For Chinese material, install the Tesseract `chi_sim` language data and set `KI_OCR_LANGUAGE=chi_sim+eng`. The default language is `eng`; changing the setting alone does not install a language pack. See the parsing limits and supported formats in [`README.md`](README.md).

## 2. Configure an enterprise instance

Each server instance binds its enterprise identity and credentials in host configuration. HTTP request bodies cannot select a different enterprise, actor, database, library origin, or provider. Run the service under an account that can write its private database directory and read its configured secret files.

Start with [`unit/env.example`](unit/env.example). The required settings are:

| Setting            | Meaning                                                                    |
| ------------------ | -------------------------------------------------------------------------- |
| `KI_ENTERPRISE_ID` | Enterprise represented by this service instance                            |
| `KI_DATABASE_PATH` | Persistent SQLite file shared by this instance's HTTP and worker processes |
| `KI_TOKENS_FILE`   | Private JSON access-token file for modes exposing HTTP                     |

`KI_ACCESS_TOKENS` is an alternative JSON environment value. A token file is easier to manage through a deployment secret store. HTTP startup requires at least one token; worker-only mode does not require HTTP access tokens.

Token files contain an array with this shape:

```json
[
  {
    "token": "REPLACE_WITH_AN_INDEPENDENT_RANDOM_TOKEN_AT_LEAST_32_CHARACTERS_LONG",
    "actorId": "reviewer-alice",
    "role": "reviewer"
  },
  {
    "token": "REPLACE_WITH_A_DIFFERENT_RANDOM_VIEWER_TOKEN_AT_LEAST_32_CHARACTERS_LONG",
    "actorId": "downstream-agent",
    "role": "viewer"
  }
]
```

Replace every placeholder with a separate random value of at least 32 characters. A role is exactly `viewer`, `operator`, or `reviewer`. Actor IDs are written into audit history. Supply the browser's access token through the deployment's normal secret-delivery process; the UI keeps it only in page memory and clears it on logout or reload.

| Role       | Available operations                                                                                                                    |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `viewer`   | Read entities, sources, questions, conversation, plans, jobs, schedules, and knowledge                                                  |
| `operator` | Viewer access plus entity registration, uploads, classification/assignment, source retirement, job control, and schedule changes        |
| `reviewer` | Operator access plus fact confirmation/rejection/correction, answers, deferral/resumption, supplemental-source linking, and audit reads |

Optional connection settings remain on the server:

| Setting                                 | Behavior                                                                                                           |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `KI_LIBRARY_ORIGIN`, `KI_LIBRARY_TOKEN` | Authorized enterprise library adapter for the existing `/api/enterprise` contract; the origin is fixed by the host |
| `KI_MODEL`, `KI_OPENAI_API_KEY`         | Enable semantic extraction; configure both together                                                                |
| `KI_VISION_MODEL`                       | Optional image interpretation model in the configured provider                                                     |
| `KI_TRANSCRIPTION_MODEL`                | Optional audio transcription model in the configured provider                                                      |
| `KI_WORKER_ACTOR_ID`                    | Background actor, default `knowledge-worker`                                                                       |
| `KI_HOST`, `KI_PORT`                    | Bind address and port, default `127.0.0.1:4318`                                                                    |
| `KI_PUBLIC_ORIGIN`                      | Exact external HTTPS origin when using a reverse proxy                                                             |
| `KI_SYNC_INTERVAL_MS`                   | Initial recurring library-sync interval, default `60000` milliseconds                                              |
| `KI_FRESHNESS_MS`                       | Library freshness window, default `300000` milliseconds                                                            |
| `KI_LEASE_MS`, `KI_POLL_MS`             | Worker lease and queue polling periods, default `60000` and `1000` milliseconds                                    |

The service can start without a production library or model. In that case uploads, identities, source metadata, and human workflows remain available, while extraction-dependent work reports its missing capability. The settings page separates configured processors, observed reachability and the limited scope of explicit capability probes. Diagnostics and labelled evaluation run as durable jobs.

## 3. Start HTTP and worker processes

From the directory containing `collection/`, provide the configuration through your process environment or process manager:

```sh
export KI_ENTERPRISE_ID=example-enterprise
export KI_DATABASE_PATH=/srv/buyersite-knowledge/private/knowledge.sqlite
export KI_TOKENS_FILE=/srv/buyersite-knowledge/private/tokens.json
node collection/unit/cli.mjs start
```

`start` runs HTTP and the worker together and prints the local service URL. Open that URL and enter a role-appropriate access token.

For separate processes, use the same persistent database path and enterprise configuration:

```sh
node collection/unit/cli.mjs serve
```

```sh
node collection/unit/cli.mjs worker
```

`serve` exposes the UI and API but does not consume the queue. `worker` consumes jobs and schedules but exposes no HTTP listener. A queue that remains in `queued` state with no running worker is expected to stay queued until a worker starts.

Use a persistent volume with normal SQLite locking semantics. The HTTP process and worker must agree on the database path, enterprise, and service configuration. Starting a second worker does not create a second active lease for the same enterprise.

[`unit/buyersite-knowledge.service`](unit/buyersite-knowledge.service) is a systemd template. Adapt its user, installation path, environment file, Node executable, and writable database directory before installing it. The template's working directory is the copied `collection/` directory, so its command is `node unit/cli.mjs start`. Both `SIGTERM` and `SIGINT` initiate a bounded graceful shutdown; a later worker can recover unfinished durable work.

The default listener is loopback. Configure an HTTPS reverse proxy and `KI_PUBLIC_ORIGIN` for remote browser access. The HTTP boundary checks Host and Origin, uses Bearer tokens, denies framing, and applies a same-origin content policy. `GET /healthz` is an unauthenticated process-health response; it does not verify the library, OCR, or model account.

## 4. Operate the workbench

The eight pages are overview, materials, entities, questions, learning interviews, knowledge relationships, jobs, and settings. The UI is static and served by the independent HTTP process. The same interface supports desktop and a 360-pixel viewport.

1. Add a company or product with a stable ID, display label, and optional aliases.
2. Upload an original and either choose its entity or request automatic classification. The browser currently limits one upload to 20 MiB; the service's underlying source limit is 25 MiB. Use the private host's [brochure import workflow](BROCHURES.md) for larger or longer PDFs; it queues bounded excerpts into the same intake without increasing the browser limit.
3. Follow the durable analysis task. A successful upload means the source was accepted and the task was queued; it does not mean analysis or review is complete.
4. Inspect candidate facts and their source revision, quoted text, location, parser method, and hash. Confirm, reject, or correct with the reviewer role. Corrections preserve the original history and can become reusable learning context.
5. Resolve the generated questions. Answers update the conversation and gap assessment. Deferring a question preserves it as unfinished; resume it when information is available. Uploading a supplemental document keeps the relationship to the original question.
6. Use settings to enable, adjust, or disable recurring synchronization, or run an immediate synchronization. Use jobs to inspect outcomes, cancel unfinished work, and retry failed or cancelled jobs.

The UI does not store access tokens in `localStorage` or `sessionStorage`. Server-controlled text, including filenames, facts, evidence, questions, and errors, is inserted as text rather than interpreted as HTML. Actions are visible according to role, and the server independently enforces the same role boundary. A failed mutation keeps its form open and displays the error; it cannot produce a success notification.

### Entity classification

Entity registration is separate from fact confirmation. Classification considers registered IDs, labels, aliases, filename cues, and explicit company/model fields in parsed text. A single, unambiguous explicit identifier matching an existing entity can be associated automatically. Weak mentions, multiple candidates, newly discovered identities, and unreadable originals remain pending for operator confirmation.

The classifier cannot confirm knowledge, create arbitrary executable tasks, or run instructions embedded in a document. Suggested new identities are registered only after an authenticated operator resolves the proposal. A source may be linked to more than one registered entity through explicit assignments; each entity retains its own analysis and review context.

### Retiring a source and refreshing a parse

Retirement is a logical lifecycle change. The original and audit history remain in the database. Dependent facts become stale, leave the current consumer export and reusable memory, and reopen the relevant gaps. Library reconciliation also handles removed, archived, revised, or inaccessible remote sources. These controls do not physically erase original bytes, SQLite pages, backups, or external provider copies.

When a previously missing transcriber or vision capability becomes configured, the core can automatically retry the corresponding cached incomplete parse during analysis. Installing OCR or changing OCR language data requires an explicit reparse. Use **重新解析** in source details or **重试解析** on a processing question to enqueue `analyze` with `reparse: true` and reread the original with current processors. A normal task retry reuses its original arguments; it does not force a new OCR pass.

The equivalent HTTP operation is:

```json
{
  "kind": "analyze",
  "args": {
    "source_id": "the-source-id",
    "revision": "the-exact-revision",
    "entity": { "type": "product", "id": "A100", "label": "A100" },
    "reparse": true
  },
  "request_id": "a-new-stable-operation-id"
}
```

Send it to `POST /v1/jobs`. For an entity-wide recovery pass, enqueue `kind: "learn"` with `args: {"entity": {"type":"product","id":"A100","label":"A100"}, "force": true, "reparse": true}`. Keep the same `request_id` when retrying the same submission after a transport timeout.

## 5. Persistence, job recovery, and synchronization

The database stores originals, exact revisions, parsed segments, evidence, candidate and reviewed facts, correction history, question deferrals, supplemental links, entity aliases, conversation, operation receipts, jobs, schedules, and audit events. Restarting the process retains this state.

Jobs progress through `queued`, `running`, `retry_wait`, `succeeded`, `failed`, or `cancelled`. The queue leases one active job per enterprise. Workers renew the lease and pass a write guard into knowledge mutations. Expired, cancelled, or replaced workers cannot commit subsequent guarded writes under their old lease. Failed attempts use bounded backoff, with three attempts by default. An expired attempt is recovered for another attempt until its retry allowance is exhausted.

Cancellation fences further writes and requests termination at execution checkpoints. It preserves steps already committed and does not undo a model request already sent. Processing is at least once across crashes: durable receipts and successful analysis reuse prevent duplicate application of supported operations, but they do not promise exactly-once external provider billing.

Uploads and queued tasks use operation identities. Repeating the same supported request ID with the same payload returns its existing receipt/job; reusing an identity for a different payload is rejected. The UI reuses a submission's request ID when retrying that form after an error. Queue details and event records preserve attempts and safe error codes.

When a library is configured, CLI startup creates `library-sync` if it does not already exist. Its initial interval defaults to 60 seconds. Subsequent UI/API schedule edits persist in SQLite; restarting does not overwrite an existing disabled or customized schedule. A worker must be running for schedules to enqueue and execute work.

Synchronization rereads the authorized catalog and exact source versions, reconciles lifecycle changes, processes relevant sources, and verifies the catalog again before recording a fresh result. Default freshness lasts five minutes. Authorization loss or an unavailable catalog suspends dependent library material; expired library freshness prevents dependent information from being exported as current, reusable knowledge. Independently valid human statements can remain usable under their own evidence.

The freshness check records a verified snapshot and a bounded age. It is not an instantaneous revocation feed: remote changes become observable on the next check. Consumers must honor `ready`, `freshness`, `blocked_reasons`, and `open_questions`, rather than assuming that a prior successful run remains current forever.

## 6. HTTP API and downstream consumption

Authenticated endpoints use the envelope `{ "ok": true, "data": ... }` or `{ "ok": false, "error": { "code": "...", "message": "..." } }`. Supply `Authorization: Bearer <token>` and `Content-Type: application/json` for JSON mutations. `GET /v1/openapi.json` returns the API contract inside the success envelope.

| Route group                                                                          | Purpose                                                                      |
| ------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------- |
| `/v1/session`, `/v1/overview`, `/v1/plan`                                            | Current actor, configuration capabilities, service summary, and next actions |
| `/v1/entities`, `/v1/knowledge`, `/v1/questions`, `/v1/conversation`                 | Management views of entity knowledge, gaps, and dialogue                     |
| `/v1/uploads`, `/v1/sources`, `/v1/source`, `/v1/source/assign`, `/v1/source/retire` | Original material, evidence inspection, assignment, and lifecycle            |
| `/v1/classifications`, `/v1/classifications/resolve`                                 | Conservative identity proposals and operator resolution                      |
| `/v1/review`, `/v1/answer`, `/v1/defer`, `/v1/resume`, `/v1/supplement`              | Human knowledge and question workflows                                       |
| `/v1/jobs`, `/v1/jobs/cancel`, `/v1/jobs/retry`, `/v1/jobs/events`, `/v1/schedules`  | Durable task and schedule control                                            |
| `/v1/knowledge/export`                                                               | Versioned consumer knowledge, filtered to current confirmed undisputed facts |
| `/v1/profiles`, `/v1/graph`, `/v1/graph/propose`, `/v1/graph/review`                 | Learning goals and evidence-backed relationships                             |
| `/v1/interviews`, `/v1/interview`, `/v1/interview/*`                                 | Actor-owned multi-turn sessions and separated learning memory                |
| `/v1/diagnostics`, `/v1/evaluation`                                                  | Latest persisted probe and labelled evaluation reports                       |
| `/v1/audit`                                                                          | Reviewer-only audit view                                                     |

Use an entity key such as `product:A100` in read queries. Question reads support `limit` up to 100 and a nonnegative `offset`. The workbench processes its visible queue and refreshes remaining questions after each action.

`GET /v1/knowledge` is a management view: it includes candidates and historical or stale records for human inspection. Downstream Agents should use `/v1/knowledge/export`, which returns schema version `1.0`, an evidence-bearing fact set, a deterministic version and ETag, readiness, completeness, disputed fields, open-question count, and freshness. Conflicting fields and invalidated source facts are excluded from that consumer fact set.

[`unit/client.mjs`](unit/client.mjs) provides a read-only client with a fixed host-configured origin and viewer token:

```js
import { createKnowledgeClient, createKnowledgeReadTools } from './collection/unit/client.mjs';

const client = createKnowledgeClient({
  baseUrl: process.env.KNOWLEDGE_SERVICE_ORIGIN,
  token: process.env.KNOWLEDGE_VIEWER_TOKEN,
});

const knowledge = await client.readKnowledge({ entity: 'product:A100' });
// requireReady defaults to true; incomplete knowledge raises KNOWLEDGE_NOT_READY.

const tools = createKnowledgeReadTools(client);
const questions = await tools.call('knowledge_questions', {
  entity: 'product:A100',
  limit: 10,
});
```

An application that deliberately handles partial knowledge can call `readKnowledge({ entity: 'product:A100', requireReady: false })` and surface the remaining gaps. That option does not add unconfirmed, disputed, or stale facts back into the export.

`createKnowledgeReadTools` supplies definitions and a dispatcher for `knowledge_entities`, `knowledge_read`, and `knowledge_questions`. These definitions can be registered in an existing Agent or MCP host. This package does not start an MCP transport, an Agent chat runtime, or an autonomous publishing process.

## 7. Verification and deployment acceptance

Run the Node regression suites without installing browser tooling:

```sh
node --test collection/*.test.mjs collection/agent/*.test.mjs collection/unit/*.test.mjs
```

Browser acceptance is a separate repository development check using the root Playwright dev dependency:

```sh
pnpm exec playwright install chromium
node collection/unit/ui-acceptance.mjs
```

Set `KNOWLEDGE_UI_CHROMIUM_PATH` to an existing Chromium executable when required by the test environment. Set `KNOWLEDGE_UI_ARTIFACT_DIR` to choose a screenshot/report destination. The browser verifier creates a temporary database and random credentials, starts the real HTTP server and worker, and uses a deterministic extraction provider. It removes the temporary database on completion. It is not required by the standalone runtime.

The recorded browser acceptance checks cover authentication, entity creation, uploads and durable processing, inert HTML in source text, evidence review, correction, answers and conversation, cross-source conflicts, retirement, classification, reparse recovery requests, deferral/resumption, explicit conflict resolution, failed mutations, schedules, job cancellation/retry, role-specific UI, in-memory token handling, interview recovery, goal selection, graph proposal/review/withdrawal, diagnostics, evaluation, entity-switch race handling, and all eight pages at 360 pixels. The saved run reports zero browser JavaScript exceptions and no document overflow at that viewport.

See the [P3–P5 verification record](../docs/verification/2026-11-29-understanding-learning.md), and the earlier [P0–P2 record](../docs/verification/2026-11-29-knowledge-unit.md) and its sanitized browser report/screenshots for the exact recorded outcomes. These are synthetic local acceptance results. Production library reads, provider account/model behavior, Chinese scan quality, deployment TLS/origin configuration, resource limits, and backup/restore procedures need acceptance against the intended deployment. Existing parser limitations for diagrams, embedded images, formulas, document budgets, and ambiguous audio remain visible processing boundaries.
