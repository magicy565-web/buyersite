# Buyersite 2.0 execution roadmap

## Product definition

Buyersite is an Astro Website Builder MCP. The first product investment is a high-quality Visual Engine. Procurement, sourcing, CRM, merchant support, enterprise knowledge management, marketing attribution and video generation are outside the product boundary.

## Workstreams and exit criteria

### P0 — Product cleanup and neutral foundation
- Replace the Material Notes/Burel Factory site identity with Buyersite.
- Remove buyer, supplier, enquiry, evidence-notebook and magazine-specific pages and content from the active product.
- Remove runtime APIs, database migrations and dependencies that exist only for those workflows.
- Preserve generic Astro, secure project isolation, media-rights, private preview and screenshot-review code.
- Exit: no active product copy, route, fixture, build dependency or runtime API refers to the old buyer-magazine workflow; a clean starter site builds.

### P1 — Visual Engine
- Visual brief and model adapter with bounded JSON output.
- Design System v1 schema, normalization, fingerprint and revision lifecycle.
- Visual Director produces multiple art directions, not one category-to-theme lookup.
- Layout Planner composes pages from trusted allowlisted components.
- Typography and responsive layout tokens.
- Image Art Director and rights-aware asset registry.
- Exit: synthetic creative briefs produce validated, distinct designs and deterministic page plans.

### P2 — Astro Builder and templates
- Generic project schema and content schema.
- Trusted Astro component registry and page composer.
- First four template families: Luxury/Editorial, Modern SaaS, Commerce, Creative Studio.
- Shared navigation, footer, forms, SEO, sitemap, 404 and asset optimization.
- Exit: four synthetic sites build independently without content, asset or tenant leakage.

### P3 — Visual QA
- Playwright screenshots at 1440, 1024, 768, 390 and 360 pixels.
- Browser console, network, font, image, overflow and navigation checks.
- AI visual review with structured findings and screenshot-bound receipts.
- Revision loop that turns findings into a bounded design-system/page change.
- Exit: no critical/major findings; key viewport coverage complete; accessibility and performance checks pass.

### P4 — MCP Server
- Project create/read/update/archive.
- Design brief, alternatives, selection and revision.
- Page plan/generation and asset management.
- Preview, visual review, revision, build and status.
- Project isolation, authorization, idempotency, bounded inputs and audit records.
- Exit: MCP protocol tests exercise a full synthetic project lifecycle.

### P5 — Delivery
- Explicit user approval of an immutable source/build fingerprint.
- Authorized hosting adapter and environment/secret management.
- Publish, health check, rollback and release audit.
- Exit: end-to-end synthetic and authorized staging deployment succeeds; production credentials are never required in tests.

## Engineering guardrails

- Astro is the website framework and source of truth. React is limited to interactive islands.
- AI returns schema-validated data and allowlisted component selections, never executable code.
- Every project and artifact is tenant/project scoped.
- A design revision invalidates visual approval of the prior revision.
- Preview is private by default. Publishing requires explicit authorization and approval.
- Do not merge old buyer-agent, sourcing, merchant-support, marketing or knowledge-hub PRs into this product.
- Keep legacy history and existing main branch intact until the replacement passes acceptance.

## Current status

The work is on `refactor/visual-engine-first` and Draft PR #31.

Implemented on the branch:
- Product identity and Buyersite marketing homepage replace the Burel/Material Notes pilot.
- Buyer magazine routes, buyer data/content, buyer components, buyer runtime, enquiry/event migrations and enterprise Studio-bound builder/worker code have been removed from the active application.
- Generic Design System and Website Project contracts, normalized design fingerprints, bounded brief handling, art-direction options and deterministic page recipes are present.
- CSS token emission, trusted component registry and page-plan validation are implemented with tests.
- A minimal Astro starter and project compiler now generate isolated Astro projects from validated structured data.
- The local stdio MCP service creates projects, builds their Astro sites and opens loopback previews. Tests cover all three tools with a two-page project.
- CI runs Visual Engine and Site Builder tests, MCP lifecycle tests, Astro check/build and brand-site browser tests at five widths.

Still incomplete:
- Full legacy documentation/evidence cleanup and dependency/lockfile pruning.
- The GitHub Actions account billing issue prevents hosted verification jobs from starting.
- Automated screenshot-bound visual review and revision of generated sites.
- Real model provider integration and AI image generation workflow.
- Additional project lifecycle and editing tools, authorized publishing and rollback.
