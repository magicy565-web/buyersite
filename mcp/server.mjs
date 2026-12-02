import { resolve } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { designBrief, designStore } from './designs.mjs';
import { previewServers } from './preview.mjs';
import { projectStore } from './projects.mjs';

const root = resolve(process.env.BUYERSITE_PROJECT_ROOT || resolve(import.meta.dirname, '../.generated/mcp'));
const projects = projectStore(root);
const designs = designStore(root, projects);
const previews = previewServers();
const mcp = new McpServer({ name: 'buyersite', version: '0.2.0' }, {
  instructions: 'For a new site with an open design brief, use get_design_brief, propose_designs and preview_design to compare renderable alternatives. Use select_design to save the exact chosen direction. Use create_project for a supplied page plan or a simple starter.',
});
const projectId = z.string().trim().regex(/^[a-z0-9][a-z0-9-]{2,62}$/);
const text = (max) => z.string().trim().min(1).max(max);
const record = z.record(z.string(), z.unknown());
const pages = z.array(z.object({
  id: text(49), path: text(200), title: text(100), purpose: text(300),
  sections: z.array(z.object({ component: text(40), variant: text(32).optional(), content: record })).min(1).max(20),
})).min(1).max(40).describe('Trusted component plan including the homepage at /');
const brief = {
  projectId, name: text(100), siteType: z.enum(['luxury', 'saas', 'commerce', 'creative']).default('creative'),
  business: text(500), audience: text(500), goals: z.array(text(240)).max(8).optional(),
  references: z.array(z.url({ protocol: /^https$/ }).max(2048)).max(8).optional(),
  constraints: z.array(text(240)).max(12).optional(),
};
const directionId = z.string().regex(/^[a-z][a-z0-9-]{1,48}$/);
const choice = { projectId, directionId, batchId: z.string().regex(/^[a-f0-9]{64}$/) };

function toolResult(result) {
  return { structuredContent: result, content: [{ type: 'text', text: JSON.stringify(result) }] };
}

mcp.registerTool('create_project', {
  description: 'Create a local Buyersite project with a Luxury, SaaS, Commerce or Creative theme. Supply a validated page plan and design system to customize the starter.',
  inputSchema: {
    ...brief,
    designSystem: record.optional().describe('Buyersite Design System v1'),
    pages: pages.optional(),
  },
  annotations: { openWorldHint: false, destructiveHint: false },
}, async (input) => toolResult(await projects.create(input)));

mcp.registerTool('get_design_brief', {
  description: 'Get the criteria, supported sections and working interactions to use when planning three website directions.',
  inputSchema: {},
  annotations: { readOnlyHint: true, openWorldHint: false },
}, () => toolResult(designBrief()));

mcp.registerTool('propose_designs', {
  description: 'Validate and save three complete design directions authored from the same brief. Returns a batch identifier, differences in opening sections and each candidate fingerprint.',
  inputSchema: {
    ...brief, visitorTask: text(500),
    directions: z.array(z.object({
      directionId, title: text(100), rationale: text(600), tradeoff: text(600), pages, designSystem: record.optional(),
    })).length(3),
  },
  annotations: { openWorldHint: false, destructiveHint: false, idempotentHint: true },
}, async (input) => toolResult(await designs.propose(input)));

mcp.registerTool('preview_design', {
  description: 'Build one candidate direction and open its own local preview without creating the final project.',
  inputSchema: choice,
  annotations: { openWorldHint: false, destructiveHint: false, idempotentHint: true },
}, async (input, { signal }) => {
  const { dist, sourceFingerprint } = await designs.build(input, signal);
  return toolResult({ ...input, sourceFingerprint, url: await previews.open(dist) });
});

mcp.registerTool('select_design', {
  description: 'Promote a previously previewed candidate to a project by saving its page plan and built site. An existing project is preserved.',
  inputSchema: choice,
  annotations: { openWorldHint: false, destructiveHint: false, idempotentHint: true },
}, async (input) => toolResult(await designs.select(input)));

mcp.registerTool('generate_site', {
  description: 'Compile a saved project and build its static Astro site locally. Reuse the completed build for the same project on retries.',
  inputSchema: { projectId },
  annotations: { openWorldHint: false, destructiveHint: false, idempotentHint: true },
}, async ({ projectId }, { signal }) => toolResult(await projects.generate(projectId, signal)));

mcp.registerTool('preview_site', {
  description: 'Open the generated site on this machine and return its loopback preview URL for the browser.',
  inputSchema: { projectId },
  annotations: { openWorldHint: false, destructiveHint: false, idempotentHint: true },
}, async ({ projectId }) => toolResult({ projectId, url: await previews.open(await projects.previewPath(projectId)) }));

mcp.server.onclose = () => { void previews.close(); };
await mcp.connect(new StdioServerTransport());
