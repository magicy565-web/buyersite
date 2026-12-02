import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

async function list(entry, env) {
  const client = new Client({ name: 'buyer-site-contract-test', version: '0.1.0' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL('../' + entry, import.meta.url))],
    env, stderr: 'inherit',
  });
  try {
    await client.connect(transport);
    return (await client.listTools()).tools.map((t) => t.name).sort();
  } finally { await client.close(); }
}
test('SDK stdio handshake: public process exposes only public tools', async () => {
  assert.deepEqual(await list('public.mjs', {
    BUYERSITE_ORIGIN: 'https://buyersite.example', BUYERSITE_EDITION_ID: 'synthetic',
  }), ['get_buyer_brief', 'get_site_profile', 'list_buyer_readings', 'prepare_enquiry_draft', 'search_public_evidence']);
});
test('SDK stdio handshake: operator process is read-only unless trusted directory is configured', async () => {
  const env = { BUYERSITE_ENTERPRISE_ID: 'ent_synthetic',
    BUYERSITE_BRIDGE_TOKEN: 'synthetic_bridge_token_012345678901234567890' };
  assert.deepEqual(await list('operator.mjs', env),
    ['get_site_job', 'get_site_visual_review', 'list_site_jobs']);
  assert.deepEqual(await list('operator.mjs', { ...env, BUYERSITE_TRUSTED_JOB_DIR: process.cwd() }),
    ['get_site_job', 'get_site_visual_review', 'list_site_jobs', 'queue_private_site_build']);
});
