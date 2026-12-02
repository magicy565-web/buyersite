import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { AdapterError } from './http.mjs';

export function makeServer(name) {
  return new McpServer({ name, version: '0.1.0' });
}
export function register(server, name, description, inputSchema, handler, readOnly = true) {
  server.registerTool(name, { description, inputSchema,
    annotations: { readOnlyHint: readOnly, destructiveHint: false, idempotentHint: readOnly,
      openWorldHint: true },
  }, async (args) => {
    try {
      const result = await handler(args);
      return { content: [{ type: 'text', text: JSON.stringify(result) }] };
    } catch (error) {
      // Never return arbitrary exception messages, environment values or upstream bodies.
      const code = error instanceof AdapterError ? error.code : 'ADAPTER_FAILED';
      return { isError: true, content: [{ type: 'text', text: JSON.stringify({ error: code }) }] };
    }
  });
}
export async function start(server) {
  await server.connect(new StdioServerTransport());
}
