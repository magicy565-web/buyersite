# Buyersite Visual Engine

The Visual Engine is the first product priority. It turns a bounded creative brief into a validated design system that the Astro builder can render. Models may propose design decisions; they never supply executable code.

## Contract

- A project has one immutable design-system revision and fingerprint.
- Design decisions include brand identity, color, spacing, radii, shadows, borders, type scale, grid, responsive breakpoints, components and motion.
- Every visual revision changes the fingerprint. A previously approved preview cannot silently approve changed design tokens.
- The model output is JSON under `design-system.schema.json`; `director.mjs` performs runtime validation and canonical normalization.
- Astro components and templates remain trusted source code. Model output may select allowlisted components and tokens only.

## Visual direction workflow

1. Create a brief describing the business, audience, goals, reference URLs and constraints.
2. Generate two or three distinct art directions before choosing one.
3. Produce the design-system JSON, then validate and fingerprint it.
4. Compile a real Astro preview with the selected components and assets.
5. Capture desktop (1440px), tablet (768px) and mobile (390px/360px) screenshots.
6. Review hierarchy, typography, spacing, imagery, responsive behavior, accessibility and visual consistency.
7. Revise the design system and rebuild until no critical or major visual issues remain.

## First milestone

This initial module establishes the safe contract, normalization and test coverage. It does not yet call a model, render arbitrary generated CSS, create a visual editor or deploy websites. Those are subsequent integrations with the existing Astro Site Builder and screenshot-review pipeline.

## Quality principles

- Distinctive art direction, not interchangeable template skins.
- Strong first viewport and clear content hierarchy.
- Real, relevant imagery with explicit usage rights; never substitute generic geometry for a meaningful hero image.
- Intentional layout variation across page types.
- Mobile layouts designed as compositions, not compressed desktop pages.
- Accessible contrast, visible focus, semantic HTML and reduced-motion support.
