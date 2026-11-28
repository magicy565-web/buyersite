# Knowledge hub increment (P6-P8)

The independent package remains host-application-free. This increment adds `hub/`, a local companion process opening the same private SQLite database via the existing `createKnowledgeUnit` and `openJobStore`. It does not start a public server or change site publication. The current package is version 0.6.0, a review candidate with real core integration and [long-brochure intake](BROCHURES.md), not a production release.

## Knowledge reads (P6)

- `knowledge_search`: bounded Chinese/English lexical/concept ranking, optional hybrid vector similarity. It uses the **live confirmed-only consumer export**, not a cached copy of evidence. Without embeddings, the response explicitly says `lexical_concepts`; no semantic-model claim. Explicit `entities` are recommended; the default scans at most 20 registered entities and ranks up to 128 facts (64 with embeddings); omitted scope/facts and incomplete entities are reported. This is not a persistent vector index or exhaustive enterprise search.
- `knowledge_ask`: extractive retrieval-augmented answer with fact IDs, source versions, evidence quotes and locators. No generative answer model or automatic conclusion is used. Search relevance is not entailment; an evidence hit does not establish the premise, and a missing hit does not establish a negative fact.
- `knowledge_profile`: confirmed company/product facts, completeness, blocked reasons, disputed fields and currently usable relationships; limited to 100 facts and 100 graph entries with explicit truncation.
- `knowledge_compare`: explicit same-field comparison across entities, preserves statements, conditions, and units. `knowledge_trace`: two explicit directed confirmed graph edges, not a transitive assertion. `from` and `via` are registered company/product keys; `to` may also be an exact statement node key from `knowledge_profile`, so a real company -> product -> material/application/certification path can be inspected. The full statement and its conditions remain intact. Unsupported or incomplete evidence is reported. No arbitrary deductive or regulatory inference is claimed.
- Search rechecks semantic export versions after asynchronous embedding; changed or revoked evidence fails closed. These are point-in-time reads, not an atomic multi-entity read transaction or a permanent revocation guarantee.

For actual embeddings the host must set `KI_HUB_EMBED_MODEL`, `KI_HUB_EMBED_KEY`, and `KI_HUB_ALLOW_EXTERNAL_EMBEDDING=yes` after deciding that the query and confirmed fact text may be sent to OpenAI's fixed HTTPS embeddings endpoint. No original file bytes are sent by this path. Per-request input/response bounds and persistent daily attempt reservations apply. With no configuration, no network call is made. The real model and its accuracy require separate acceptance. No API keys should be committed.

## MCP stdio and learning requests (P6-P7)

Use Node 24 and configure the same `KI_ENTERPRISE_ID` and `KI_DATABASE_PATH` as the knowledge service (see STANDALONE-UNIT.md). Launch as a local MCP subprocess:

```sh
KI_HUB_ACTOR_ID=sales-agent KI_HUB_ROLE=requester node collection/hub/cli.mjs mcp
```

Host MCP client configuration: command `node`, args `["/absolute/path/collection/hub/cli.mjs", "mcp"]`, environment from the private deployment. The stdio transport supports initialize, initialized notification, ping, tools/list, and tools/call, with newline-delimited JSON-RPC. Frame buffering is capped at 256 KiB while reading; an oversized frame is discarded through its newline before accepting another frame. It does not provide HTTP/SSE, full protocol coverage or remote authentication. Do not expose its process to untrusted parties; the host must bind each actor/role and restrict filesystem and environment access. The reader role exposes only five read tools; requester/operator additionally exposes three demand tools. There are no administrative MCP tools or direct confirmations.

`learning_request` accepts `request_id`, registered `entity`, exact field key, question and priority 1-10. Requester identity comes from the host, never request data. Idempotency rejects changing an already used request ID; status/list are actor- and tenant-scoped. The text is stored as a request, never an executable command or confirmed fact. An available field means evidence exists for the field, not that the requesting Agent's complete question has been answered.

The operator tick selects pending requests, checks the current confirmed field and reserves at most one `learn` dispatch per entity per UTC day, then submits an idempotent job to the existing worker. Reserved outbox rows recover after enqueue/receipt interruption. Completed, failed and cancelled jobs with unresolved gaps go to `needs_review`; no infinite automatic redispatch. Admission, dispatched-job polling and evidence rechecks each process at most `limit` rows (default 10, maximum 50), so exhausted admission budgets cannot hide completed jobs. Rechecks mark removed evidence as unresolved. The hub worker is **not** the underlying analysis worker; run the existing `start` or `worker` too. With `KI_HUB_AUTO_PLAN=yes`, each tick also discovers bounded missing-field questions from the existing learning plan (20 entities, 10 questions each, up to 10 selections). Existing demand IDs are skipped in favor of unseen gaps so repeated planning advances within that bounded scope; when all are known, repeated calls return existing IDs without creating duplicates. Conflict and source-processing questions still require normal review. There is no autonomous web browsing, external messaging or auto-confirmation.

```sh
KI_HUB_ROLE=operator KI_HUB_ACTOR_ID=knowledge-planner node collection/hub/cli.mjs tick
KI_HUB_ROLE=operator KI_HUB_ACTOR_ID=knowledge-planner KI_HUB_AUTO_PLAN=yes node collection/hub/cli.mjs worker
KI_HUB_ROLE=operator KI_HUB_ACTOR_ID=knowledge-planner node collection/hub/cli.mjs metrics
```

`KI_HUB_DAILY_LEARN` (default 5, zero pauses new reservations), `KI_HUB_DAILY_EMBED` (default 20, zero disables new embedding attempts), and `KI_HUB_INTERVAL_MS` (default 60000) are host policy; all processes for an enterprise must agree. Metrics report queue status, reserved dispatch/embedding attempt limits, and the existing provider invocation observations (including existing optional cost estimates). These are admission limits, **not hard monetary caps**: one learn job can make several model calls, existing scheduled/manual worker jobs bypass the hub budget, and incomplete provider observations are not a billing ledger. Provider-wide pre-call token/cost enforcement, dashboards and alerts remain future work. The hub currently has no management UI integration.

## Independent Docker deployment (P8)

From `collection/`, set `KI_DEPLOY_ENV` to an absolute private host environment file (enterprise ID, optional model/library configuration), and `KI_DEPLOY_TOKENS` to an absolute private JSON token file readable by container UID 1000 (not in the image). Set `KI_HUB_ACTOR_ID` separately for MCP/worker. Do not commit either secret file. Compose publishes the existing workbench only on host loopback and uses a persistent volume; put it behind a configured HTTPS reverse proxy if remote access is needed. The image includes Node 24, Python parsers, Tesseract English and simplified Chinese language packs. It runs as the non-root `node` user.

```sh
docker compose up -d --build
docker compose exec -T -e KI_HUB_ROLE=operator -e KI_HUB_ACTOR_ID=planner knowledge node hub/cli.mjs tick
docker compose exec -T -e KI_HUB_ROLE=requester -e KI_HUB_ACTOR_ID=sales knowledge node hub/cli.mjs mcp
```

Run the worker command under a private host process manager or through a separate supervised `docker compose exec` process with operator role. Docker build/run and production dependencies have not been exercised in the current sandbox; verify ownership, health, OCR and end-to-end inference on the deployment host. Do not mount secret files into build context. The existing unit's one-enterprise-per-instance boundary remains in force.

## Backup and restore

Host-only commands (never MCP). Backups contain original material, history and every tenant present in the configured database. Protect them as sensitive enterprise data. `VACUUM INTO` makes a consistent SQLite snapshot including committed WAL state; the backup directory must not exist. The backup includes a SHA-256/size manifest and is checked with SQLite quick_check. The digest detects accidental corruption, not malicious replacement of both data and manifest. Encrypt and store backups in an access-controlled external destination as part of deployment policy.

For the long-brochure workflow, the database contains imported PDF excerpts and their original-document metadata. It does **not** contain the complete `original.snapshot.pdf`, preparation manifest, or prepared directory. Preserve those private directories separately alongside the database backup. Restoring SQLite preserves excerpt evidence, but verifying brochure coverage or resuming import also requires the matching prepared files and serializer runtime.

```sh
node collection/hub/cli.mjs backup /private/backups/2026-11-29
node collection/hub/cli.mjs restore /private/backups/2026-11-29 /private/recovery/recovered.sqlite
```

Restore verifies manifest and integrity, refuses existing database and WAL/SHM/journal sidecars, and writes a new file. Never point a running service at the destination during recovery. Stop the service, inspect the restored tenant, validate data and roles, then explicitly change the configured database path. The snapshot includes learning queues and historical state, so review outstanding jobs before restarting; it does not snapshot model credentials, OS configuration, external library or external provider copies. No production data or restore is performed here. Retention/physical erasure, encrypted offsite rotation and recovery drills remain deployment work.

## Test evidence and limits

Run `node --test collection/hub/hub.test.mjs collection/hub/core-integration.test.mjs` for the complete hub suite. On 2026-11-29, **25 tests passed under Node 24.22.3**, with no failures or skips: 23 hub tests and 2 actual core integration tests. The hub tests exercise real Node streams, bounded framing, SQLite persistence, WAL snapshot/restore, request isolation, budget reservation, enqueue/receipt interruption, source-version fencing, planning progress and mock embedding transport. The integration tests instantiate the actual knowledge unit, worker, job store and graph, verify candidate/confirmed separation, read through the host MCP CLI, trace company -> product -> material with full qualifiers, restore the database and withdraw source evidence. All fixtures are synthetic; providers and embeddings are test doubles, so these results do not establish real-model accuracy or production connectivity.

The full collection regression, document acceptance and repository checks are recorded separately in the verification notes for this increment. Docker remains unavailable in this environment; container build/run and deployment-host recovery are outstanding. Remote CI and the public release review gate are separate from these local test results. No merge or deployment is implied.

## UGC video tools

Enable these tools for a trusted requester or operator MCP session with
`KI_HUB_ALLOW_UGC_VIDEO=yes`, `KI_HUB_MUSE2API_URL` (the provider origin, for
example `http://127.0.0.1:18610` on the same host), and
`KI_HUB_MUSE2API_KEY` in the server environment. The MCP process and the
consumer of returned media links need network access to that origin.

1. Call `draft_ugc_video` with a registered `product:<id>` and an HTTPS
   product image URL accessible to Muse2API. The draft includes a storyboard,
   an editable prompt, confirmed evidence, and separate voiceover and subtitle
   suggestions for postproduction.
2. After reviewing the prompt and image, call `generate_ugc_video` with the
   draft ID, `approved: true`, and an optional edited prompt. The image and
   approved prompt are sent to Muse2API for generation.
3. Call `get_ugc_video_status` with the draft ID until the task finishes.
   Successful tasks include an MP4 URL. If submission is pending or unknown,
   check the Muse2API queue before creating a replacement draft to avoid
   spending video quota twice.

Drafts and upstream task mappings persist in the hub database and are scoped
to the host-provided tenant and actor.

### Multiple video APIs

Configure multiple Muse2API-compatible endpoints with
`KI_HUB_MUSE2API_PROVIDERS`. Each entry points to a secret environment
variable in the MCP process. Example:

```sh
export KI_HUB_ALLOW_UGC_VIDEO=yes
export KI_HUB_MUSE2API_PROVIDERS='[
  {"id":"primary","url":"http://127.0.0.1:18610","key_env":"KI_HUB_MUSE2API_KEY_PRIMARY"},
  {"id":"second","url":"https://video.example.com","key_env":"KI_HUB_MUSE2API_KEY_SECOND"}
]'
export KI_HUB_MUSE2API_DEFAULT_PROVIDER=primary
```

Set the two key variables through your deployment's secret configuration.
Drafts list the available provider IDs and the default. Pass `provider_id`
when generating to select a specific API, or omit it to use the default
(the first entry when no default is configured). Submitted tasks retain the
provider ID and origin. Keep old provider IDs and origins configured while
their tasks are still needed. Keys can rotate independently. Requests with
uncertain submission outcomes are never sent to another provider automatically.

The single-endpoint settings still work. For tasks created before provider
routing was added, set `KI_HUB_MUSE2API_LEGACY_PROVIDER` to the ID representing
their original endpoint when migrating to a pool. Its implicit value is
`default`, the ID used by the single-endpoint settings.
