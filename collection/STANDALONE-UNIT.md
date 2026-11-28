# Standalone enterprise knowledge learning unit

The collection agent is a private independent component, not a site-builder stage.
Its inputs are authorized originals and a trusted document-to-entity manifest;
its outputs are source-linked candidate knowledge, review questions and status.

## Run a bounded learning cycle

The existing trusted operator CLI accepts a new command:

```json
{
  "command": "library-cycle",
  "args": {
    "mode": "plan",
    "bindings": [
      {
        "documentId": "doc_00000000-0000-0000-0000-000000000001",
        "entity": { "type": "product", "id": "A12", "label": "A12" }
      }
    ],
    "questionLimit": 10
  }
}
```

Replace the example ID with an authorized document. Use the existing private
KI_DATABASE_PATH, KI_ENTERPRISE_ID, KI_ACTOR_ID, KI_LIBRARY_ORIGIN and
provider configuration described in README.md. Run:

```sh
node collection/agent/cli.mjs /private/request.json
```

Plan mode reads metadata without importing sources or invoking models.
Change mode to run to read and stage every selected exact current version
before extracting. The unit reuses durable successful source analyses after
restart; each run rechecks the selected library listing before and after
analysis. Set reparseIncomplete to true after installing missing parsers.
Failures and partial results remain visible and can be retried.

The manifest is supplied by a trusted operator, not inferred from file
names or a model. It must include all active linked library sources for
each selected entity. Unassigned documents are counted, never silently
classified. Each run allows 1–20 bindings and up to 100 questions per entity.
Readiness is scoped to the manifest, not the entire enterprise library.
An unchanged listing is a point-in-time check, not a revocation guarantee.

## Boundaries

- The host must serialize cycles and human writes for a knowledge database;
  this entry point is not a multiprocess scheduler or lease system.
- Human confirmation and correction use the existing authenticated review
  and answer operations, never the cycle or model. No automatic publication.
- A blocked run can have staged originals or prior candidate records.
  It does not return a current knowledge assessment for a blocked entity.
  The underlying core read APIs retain their existing semantics.
- A removed/archived linked source blocks the cycle; explicit source
  retirement and revocation reconciliation remain follow-up work.
- No public HTTP listener, background service, real library access,
  provider credentials or production deployment is included.
- Scheduling, authorization and outbound data approval are host obligations.

## Verification

Run `node --test collection/agent/cycle.test.mjs` for the cycle integration
tests (real local SQLite/text parsing with synthetic library and provider).
Run the existing collection suite for regression coverage. Production
acceptance still follows PILOT-READINESS.md.
