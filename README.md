# Buyersite — Astro Website Builder MCP

Buyersite is an AI-assisted website creation service built on **Astro**. Its purpose is to turn a creative brief into a distinctive, responsive, production-ready website through a focused MCP interface.

**Product priority: visual quality first.** A site that merely builds is not finished. Every generated project needs a deliberate art direction, coherent design system, excellent imagery, strong page hierarchy and carefully reviewed responsive layouts.

## Product boundaries

Buyersite owns:
- Visual direction and design-system generation.
- Astro page, layout and component composition.
- Asset selection, image generation and media-rights validation.
- Private previews, screenshot review and revision cycles.
- Astro build, output verification and authorized deployment.

Buyersite does not own procurement, buyer/supplier workflows, CRM, customer support, enterprise knowledge management, marketing attribution or UGC video generation.

## Architecture

| Layer | Responsibility |
| --- | --- |
| MCP | Project lifecycle and tools for design, pages, assets, preview, review, build and publish |
| Visual Engine | Art direction, design tokens, typography, layout planning and visual QA |
| Site Builder | Trusted Astro templates, components, routes, content and project compilation |
| Astro Runtime | Static generation, asset optimization, preview, output verification and deployment |

Astro is the website framework and source of truth. React is allowed only for focused interactive islands; generated sites should not become React SPAs. AI output is structured data validated against schemas. Models must never return executable HTML, CSS or JavaScript for direct execution.

## Visual quality bar

- Distinctive design identity rather than a recolored generic template.
- Strong hero composition, excellent typography and intentional whitespace.
- Relevant, high-quality imagery with verified usage rights.
- Layout variation appropriate to each page's purpose.
- Responsive compositions reviewed at 1440px, 1024px, 768px, 390px and 360px.
- Semantic HTML, keyboard access, WCAG AA contrast and reduced-motion support.
- Screenshot-based visual review with fixes and a second review pass.

## Development

Use Node 24 and pnpm 11.25.0.

```sh
pnpm install --frozen-lockfile
pnpm test:site-builder
node --test visual-engine/*.test.mjs
pnpm check
pnpm build
pnpm verify:output
```

The current Visual Engine milestone defines the safe Design System v1 contract, normalizes and fingerprints model-proposed design data, and tests validation. It does not yet invoke a model or render arbitrary CSS. The existing Site Builder and visual-review pipeline are being integrated in subsequent steps.

## Migration policy

The Material Notes / Burel Factory pilot is not part of the product identity. Its sample content, branding, routes and buyer conversion flows are being removed from the active application. Useful generic Astro components, site compilation, media-rights checks, private preview and screenshot-review capabilities are retained where they serve the website-builder product.

All restructuring happens on a dedicated branch until build, browser and visual acceptance pass. The default branch is not changed by this milestone.
