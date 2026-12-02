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
pnpm test:visual-engine
pnpm test:mcp
pnpm check
pnpm build
pnpm exec playwright install chromium
pnpm test:browser
```

## Use Buyersite from OpenMausBot

In **Plugins → MCP servers → Add server**, paste a stdio configuration with the absolute path to this checkout. Use the absolute Node 24 executable path if it is unavailable on the app's PATH.

```json
{
  "mcpServers": {
    "buyersite": {
      "command": "node",
      "args": ["/absolute/path/to/buyersite/mcp/server.mjs"]
    }
  }
}
```

1. Call `create_project` with a `projectId`, `name`, `business` and `audience`. Set `siteType` to `luxury`, `saas`, `commerce` or `creative`. Each family has its own layout, typography, component styling and default hero. You can supply a Design System v1 and a trusted page plan. The brief alone creates a one-page starter that uses the supplied goals when present.
2. Call `generate_site` with the same `projectId` to write the Astro source and build static HTML. Repeating the call reuses the completed build.
3. Call `preview_site` with the same `projectId` and open the returned local URL on this machine. The preview listens on `127.0.0.1` while the MCP process is running. After a restart, call `preview_site` again to reopen the saved build.

Projects default to `.generated/mcp` inside the checkout. Configure `BUYERSITE_PROJECT_ROOT` in the MCP entry to use a different local directory. This workflow uses structured project data or curated defaults and requires no model key.

See the [Astro starter content guide](site-builder/README.md#astro-starter-content) for section fields, links, footers and contact forms.

For an open-ended brief, have the connected agent call `get_design_brief` and author three alternatives for `propose_designs`. Preview each saved direction with `preview_design`, then call `select_design` to promote the chosen build. The [design workflow](visual-engine/ART-DIRECTION.md) describes the proposal criteria and browser review. The connected agent supplies the creative decisions; Buyersite validates the plans and renders them locally.

## Migration policy

The Material Notes / Burel Factory pilot is not part of the product identity. Its sample content, branding, routes and buyer conversion flows are being removed from the active application. Useful generic Astro components, site compilation, media-rights checks, private preview and screenshot-review capabilities are retained where they serve the website-builder product.

All restructuring happens on a dedicated branch until build, browser and visual acceptance pass. The default branch is not changed by this milestone.
