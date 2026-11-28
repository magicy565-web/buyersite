import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createKnowledgeClient, createKnowledgeReadTools } from './client.mjs';

test('read client is origin bound, authenticated and refuses incomplete knowledge by default', async () => {
  const requests = [];
  const client = createKnowledgeClient({
    baseUrl: 'https://knowledge.example.com',
    token: 'host-viewer-token',
    fetchImpl: async (url, options) => {
      requests.push({ url: String(url), ...options });
      return Response.json({ ok: true, data: { schema_version: '1.0', ready: false, facts: [] } });
    },
  });
  await assert.rejects(client.readKnowledge({ entity: 'product:A1' }), {
    code: 'KNOWLEDGE_NOT_READY',
  });
  assert.equal(
    (await client.readKnowledge({ entity: 'product:A1', requireReady: false })).ready,
    false,
  );
  assert.equal(requests[0].redirect, 'error');
  assert.equal(requests[0].headers.Authorization, 'Bearer host-viewer-token');
  assert.equal(
    requests[0].url,
    'https://knowledge.example.com/v1/knowledge/export?entity=product%3AA1',
  );
  assert.throws(
    () => createKnowledgeClient({ baseUrl: 'http://remote.example.com', token: 'token' }),
    { code: 'INVALID_ORIGIN' },
  );
});

test('read-only tool dispatcher rejects injected host configuration and all review/write calls', async () => {
  const tools = createKnowledgeReadTools({
    listEntities: () => ({ items: [] }),
    readKnowledge: (args) => args,
    getQuestions: (args) => args,
  });
  assert.deepEqual(await tools.call('knowledge_entities'), { items: [] });
  assert.throws(
    () => tools.call('knowledge_read', { entity: 'product:A1', enterprise_id: 'other' }),
    { code: 'INVALID_TOOL_CALL' },
  );
  assert.throws(() => tools.call('knowledge_read', {}), { code: 'INVALID_TOOL_CALL' });
  assert.throws(() => tools.call('review', {}), { code: 'INVALID_TOOL_CALL' });
  assert.throws(() => tools.call('constructor', {}), { code: 'INVALID_TOOL_CALL' });
});

test('client bounds response reads and preserves safe codes without reflecting service error secrets', async () => {
  const client = createKnowledgeClient({
    baseUrl: 'http://127.0.0.1:4318',
    token: 'viewer',
    fetchImpl: async () =>
      Response.json(
        { ok: false, error: { code: 'FORBIDDEN', message: 'secret sentinel' } },
        { status: 403 },
      ),
  });
  await assert.rejects(
    client.listEntities(),
    (error) => error.code === 'FORBIDDEN' && !error.message.includes('sentinel'),
  );
  const oversized = createKnowledgeClient({
    baseUrl: 'http://localhost:4318',
    token: 'viewer',
    fetchImpl: async () =>
      new Response('{}', { headers: { 'content-length': String(9 * 1024 * 1024) } }),
  });
  await assert.rejects(oversized.listEntities(), { code: 'RESPONSE_TOO_LARGE' });
});
