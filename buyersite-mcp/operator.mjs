import { z } from 'zod';
import { createOperatorTools, operatorConfig } from './operator-core.mjs';
import { makeServer, register, start } from './mcp.mjs';

const config = operatorConfig(process.env);
const tools = createOperatorTools(config);
const server = makeServer('buyer-site-operator');
const job_id = z.string().uuid();
register(server, 'list_site_jobs', 'List private build jobs for the operator-configured enterprise only.', {
  limit: z.number().int().min(1).max(50).optional(),
}, tools.list_site_jobs);
register(server, 'get_site_job', 'Read one private build status and immutable revision. READY is not published.', { job_id }, tools.get_site_job);
register(server, 'get_site_visual_review', 'Read private visual review bound to the current artifact hash.', { job_id }, tools.get_site_visual_review);
if (config.jobDir) register(server, 'queue_private_site_build',
  'Queue or retry an existing trusted Studio job. Requires explicit operator confirmation. Never publishes.',
  { job_id, confirm_private_build: z.literal(true) }, tools.queue_private_site_build, false);
await start(server);
