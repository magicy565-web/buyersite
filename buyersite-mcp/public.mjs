import { z } from 'zod';
import { createPublicTools, publicConfig } from './public-core.mjs';
import { makeServer, register, start } from './mcp.mjs';

const tools = createPublicTools(publicConfig(process.env));
const server = makeServer('buyer-site-public');
const page_path = z.string().min(1).max(240);
register(server, 'get_site_profile', 'Get edition identity, public knowledge revision and evidence scope.', {}, tools.get_site_profile);
register(server, 'list_buyer_readings', 'List published editorial buying notes; no private previews.', {
  offset: z.number().int().min(0).optional(), limit: z.number().int().min(1).max(50).optional(),
}, tools.list_buyer_readings);
register(server, 'search_public_evidence', 'Keyword search exact published facts and original-source citations. No inferred prices or terms.', {
  query: z.string().min(1).max(200), page_path: page_path.optional(),
  limit: z.number().int().min(1).max(20).optional(),
}, tools.search_public_evidence);
register(server, 'get_buyer_brief', 'Read one published buying brief, evidence, unknowns and questions.', { page_path }, tools.get_buyer_brief);
register(server, 'prepare_enquiry_draft', 'Prepare an unsent local draft from selected published questions; never submit or contact a supplier.', {
  page_path, question_ids: z.array(z.string().min(1).max(120)).max(30).optional(),
  quantity: z.string().min(1).max(500).optional(), application: z.string().min(1).max(500).optional(),
  delivery: z.string().min(1).max(500).optional(),
}, tools.prepare_enquiry_draft);
await start(server);
