import { resolve } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { previewServers } from './preview.mjs';
import { projectStore } from './projects.mjs';

const root = resolve(process.env.BUYERSITE_PROJECT_ROOT || resolve(import.meta.dirname, '../.generated/mcp'));
const projects = projectStore(root);
const previews = previewServers();
const mcp = new McpServer({ name: 'buyersite', version: '0.2.0' });
const projectId = z.string().trim().regex(/^[a-z0-9][a-z0-9-]{2,62}$/);
const text = (max) => z.string().trim().min(1).max(max);
const record = z.record(z.string(), z.unknown());

function toolResult(result) {
  return { structuredContent: result, content: [{ type: 'text', text: JSON.stringify(result) }] };
}

mcp.registerTool('create_project', {
  description: 'Create a local Buyersite project with a Luxury, SaaS, Commerce or Creative theme. Supply a validated page plan and design system to customize the starter.',
  inputSchema: {
    projectId, name: text(100), siteType: z.enum(['luxury', 'saas', 'commerce', 'creative']).default('creative'),
    business: text(500), audience: text(500), goals: z.array(text(240)).max(8).optional(),
    references: z.array(z.url({ protocol: /^https$/ }).max(2048)).max(8).optional(),
    constraints: z.array(text(240)).max(12).optional(),
    designSystem: record.optional().describe('Buyersite Design System v1'),
    pages: z.array(z.object({
      id: text(49), path: text(200), title: text(100), purpose: text(300),
      sections: z.array(z.object({ component: text(40), variant: text(32).optional(), content: record })).min(1).max(20),
    })).min(1).max(40).optional().describe('Trusted component plan including the homepage at /'),
  },
  annotations: { openWorldHint: false, destructiveHint: false },
}, async (input) => toolResult(await projects.create(input)));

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
