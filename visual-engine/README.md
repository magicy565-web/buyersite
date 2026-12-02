# Buyersite Visual Engine

The Visual Engine is the first product priority. It turns a bounded creative brief into a validated design system and page plan that trusted Astro components can render. Models may propose design decisions; they never supply executable code.

## Modules

- `director.mjs`: bounded visual brief, Design System v1 validation, normalization and fingerprint.
- `art-directions.mjs`: curated three-way art direction options for Luxury, SaaS, Commerce and Creative.
- `layout-planner.mjs`: deterministic, purpose-driven page composition using a trusted component allowlist.
- `design-system.schema.json`: machine-readable Design System contract.
- `project.schema.json`: machine-readable website project contract.

## Workflow

1. Create a brief describing the business, audience, goals, reference URLs and constraints.
2. Generate three distinct art directions before choosing one.
3. Produce the design-system JSON, then validate and fingerprint it.
4. Plan pages with the layout planner and a trusted component allowlist.
5. Compile a real Astro preview with selected components and approved assets.
6. Capture desktop (1440px), laptop (1024px), tablet (768px), mobile (390px) and small mobile (360px) screenshots.
7. Review hierarchy, typography, spacing, imagery, responsive behavior, accessibility and visual consistency.
8. Revise the design system or page plan, rebuild and repeat visual review.

## Security and provenance

- Every project has a revision and immutable design fingerprint.
- Every visual approval binds to the exact project revision, design fingerprint and built artifact.
- Model output is schema validated and normalized before it can reach a renderer.
- Component names are allowlisted; arbitrary HTML/CSS/JS from a model is never executed.
- Images require a source/provenance and usage-rights record before production publication.

## Current milestone boundary

This module establishes contracts, art-direction options, page composition plans and tests. It does not yet call a model, render arbitrary generated CSS, create a visual editor or deploy websites. These modules must be integrated with the existing Astro Site Builder and screenshot-review pipeline in the next implementation slices.
