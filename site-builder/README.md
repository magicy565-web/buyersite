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

## Astro starter content

Set `siteType` to `luxury`, `saas`, `commerce` or `creative`. The theme governs layout and component styles. A supplied Design System v1 supplies the color and font tokens. Stored projects without `siteType` use a matching site type from their design system industry when present, otherwise Creative. Completed artifacts continue to preview as built.

All 21 [registered section types](../visual-engine/component-registry.mjs) are rendered by the starter. Sections accept `heading`, `eyebrow` and `body`, and may link via `ctaLabel` and `ctaHref`. Set `anchor` for in-page links. Item-based sections use `items` with `title`, `body`, `image`, `imageAlt` and `href` where relevant. Product cards and pricing can use `price`. Pricing cards additionally accept `ctaLabel`, `ctaHref` and `featured`. Metrics use `title` and `value`. Testimonials use `quote`, `author` and optional `role` on the section.

`footer-minimal` takes a flat list of items with `title` and `href`. `footer-columns` accepts groups with `title` and a `links` array of the same items. Use a single footer section per page. `contact-form` posts the name, email and message fields only when supplied with an HTTPS `formAction` that accepts the form payload. Without an action, the section displays its content and any provided CTA. Links accept HTTPS, site routes such as `/work/`, and anchors such as `/work/#projects`. Images accept HTTPS or files placed under `public/assets` in generated source.

Add `category` to cards or articles to show filter buttons. Galleries with images support opening the image, previous/next controls and Escape. Give a hero the `interactive` variant and supply two or more `items` to render keyboard-operable tabs. Use `tabsLabel` or `filterLabel` for descriptive control names where needed. The generated HTML keeps content and direct image links available when scripts are disabled.

Give `hero-fullscreen` the `case-study` variant with two or more titled images to compose a photo essay. Each item has `title`, `image`, `imageAlt` and an optional caption in `body`. The optional `folio` variant on `intro-statement` presents design notes below the opening. The [design direction workflow](../visual-engine/ART-DIRECTION.md) shows how to choose this structure for a brief and verify it in the preview.

## Guardrails

- Model output is data, never executable code.
- Component selection is allowlisted.
- Media rights are checked at build time and again before publication.
- Preview output is private by default.
- Every review is bound to the exact project revision and artifact fingerprint.
- Publishing requires explicit authorization and approval.
