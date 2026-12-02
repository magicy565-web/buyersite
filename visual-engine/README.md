# Buyersite Visual Engine

The Visual Engine turns a bounded creative brief into a validated design system and page plan for trusted Astro components.

## Modules

- `director.mjs`: bounded brief, Design System v1 validation, normalization and fingerprint.
- `model-adapter.mjs`: OpenAI-compatible HTTPS structured-output adapter; requires an explicitly configured API key.
- `art-directions.mjs`: three art-direction options for Luxury, SaaS, Commerce and Creative.
- `layout-planner.mjs`: deterministic page composition using a trusted component allowlist.
- `component-registry.mjs`: trusted component IDs and bounded content contract.
- `page-plan.mjs`: page route and component plan validation.
- `css-emitter.mjs`: deterministic CSS token emission from validated design tokens.
- `design-system.schema.json` and `project.schema.json`: machine-readable contracts.

## Workflow

1. Create a bounded brief.
2. Generate three art directions; select one explicitly.
3. Ask the configured model adapter for Design System JSON.
4. Validate, normalize and fingerprint the result.
5. Plan pages using trusted component recipes.
6. Compile an Astro starter and its page data.
7. Render, capture screenshots, review, revise and rebuild.

## Model configuration

- `BUYERSITE_MODEL_API_KEY`: secret API key.
- `BUYERSITE_MODEL_ENDPOINT`: optional HTTPS OpenAI-compatible chat-completions endpoint.
- `BUYERSITE_MODEL_NAME`: model identifier.

Secrets must be provided by the hosting environment and must never be written to project JSON, generated source, logs or Git. The adapter returns structured data only; it never evaluates model-provided code.

## Security and provenance

- Component IDs are allowlisted.
- Design values are normalized and constrained before CSS emission.
- Every design has a deterministic fingerprint.
- Project output is generated into a new, isolated directory and never overwrites an existing directory.
- Images require provenance and rights validation before publication.
- Visual approval must bind to the exact project revision and build artifact.

The model adapter has a mock-based test suite. No live provider call is made during unit tests.
