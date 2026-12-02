# Buyersite Site Builder

The Site Builder is the trusted Astro generation and asset pipeline used by Buyersite. It is deliberately separate from the Visual Engine: the Visual Engine proposes structured design decisions; the Site Builder validates them and compiles trusted Astro components.

## Responsibilities

- Validate project, design-system and page-plan contracts.
- Resolve approved image assets and verify provenance and usage rights.
- Optimize images for web delivery.
- Produce private build artifacts for preview and review.
- Capture rendered pages and bind review evidence to exact artifact hashes.

## Modules retained from the previous implementation

- `capture.mjs`: browser screenshot capture utilities.
- `image-generator.mjs`: provider-adapter boundary for image generation.
- `media-import.mjs`: bounded image import and metadata handling.
- `media-policy.mjs`: media selection policy.
- `media-render.mjs`: image normalization and rendering.
- `media-review.mjs`: image review receipts and provenance checks.
- `media-rights.mjs`: licensed-media rights validation.
- `visual-review.mjs`: screenshot-based visual assessment.

`project-compiler.mjs` validates a Website Project and generates an isolated Astro source tree. The local MCP service builds that tree and opens a project-scoped loopback preview.

## Guardrails

- Model output is data, never executable code.
- Component selection is allowlisted.
- Media rights are checked at build time and again before publication.
- Preview output is private by default.
- Every review is bound to the exact project revision and artifact fingerprint.
- Publishing requires explicit authorization and approval.
