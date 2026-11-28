import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync, appendFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { createKnowledgeHub } from './knowledge.mjs';
import { openHubOperations, backupDatabase, restoreDatabase } from './operations.mjs';
import { createMcpDispatcher, runStdio } from './mcp.mjs';
import { configuredEmbedder } from './cli.mjs';
const A = 'product:A',
  B = 'product:B';
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'kh-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = join(dir, 'unit.sqlite');
  const snapshots = new Map();
  const put = (entity, facts, version = '1') => {
    const [type, id] = entity.split(':');
    snapshots.set(entity, {
      schema_version: '1.0',
      entity: { type, id, label: id },
      version,
      ready: false,
      facts,
      open_questions: 2,
      completeness: { missing: 2 },
      disputed_fields: [],
      blocked_reasons: [],
    });
  };
  const fact = (id, field, value) => ({
    id,
    field,
    value,
    evidence: [
      {
        source_id: 'doc:' + id,
        source_revision: '1',
        quote: value,
        locator: { kind: 'lines', start_line: 1 },
      },
    ],
  });
  put(A, [
    fact('a', 'product.material', '316 stainless steel'),
    fact('z', 'product.customization', 'Only on orders of 500 or more'),
  ]);
  put(B, [fact('b', 'product.material', 'Aluminum')]);
  let graph = { edges: [], has_more: false };
  const unit = {
    entities: () => [...snapshots.values()].map((s) => s.entity),
    consumerKnowledge: (e) => structuredClone(snapshots.get(e)),
    graph: { read: () => structuredClone(graph) },
    diagnostics: () => ({ metrics: { invocations: [] } }),
  };
  const jobMap = new Map();
  const jobs = {
    enqueue: ({ kind, args, idempotencyKey }) => {
      if (!jobMap.has(idempotencyKey))
        jobMap.set(idempotencyKey, { id: idempotencyKey, kind, args, status: 'queued' });
      return jobMap.get(idempotencyKey);
    },
    getJob: (id) => jobMap.get(id),
  };
  const open = (actorId = 'sales', extra = {}) => {
    const o = openHubOperations({
      databasePath: db,
      enterpriseId: 'tenant',
      actorId,
      unit,
      jobs,
      ...extra,
    });
    t.after(() => o.close());
    return o;
  };
  return {
    dir,
    db,
    put,
    fact,
    unit,
    jobs,
    jobMap,
    open,
    snapshots,
    setGraph: (v) => {
      graph = v;
    },
  };
}
const req = (entity = A, request_id = 'r1', field = 'product.lead_time') => ({
  request_id,
  entity,
  field,
  question: 'When can this ship?',
});
test('Chinese query retrieves English field with original evidence', async (t) => {
  const f = fixture(t);
  const r = await createKnowledgeHub({ unit: f.unit }).search({ query: '材质', entities: [A] });
  assert.equal(r.hits[0].value, '316 stainless steel');
  assert.equal(r.hits[0].evidence[0].quote, r.hits[0].value);
  assert.equal(r.mode, 'lexical_concepts');
});
test('extractive RAG abstains and never asserts a premise', async (t) => {
  const f = fixture(t);
  const h = createKnowledgeHub({ unit: f.unit });
  assert.equal((await h.ask({ query: 'xyzzy' })).status, 'insufficient_evidence');
  const r = await h.ask({ query: '定制', entities: [A] });
  assert.equal(r.statements[0].value, 'Only on orders of 500 or more');
  assert.equal(r.answer_type, 'extractive_evidence');
});
test('scope and evidence truncation are explicit', async (t) => {
  const f = fixture(t);
  const h = createKnowledgeHub({ unit: f.unit, maxEntities: 1, maxFacts: 1 });
  const r = await h.search({ query: 'material' });
  assert.equal(r.omitted_entities, 1);
  assert.equal(r.omitted_facts, 1);
  assert.deepEqual(r.incomplete_entities, [A]);
  await assert.rejects(h.search({ query: 'x', entities: [A, B] }), { code: 'INVALID_SCOPE' });
});
test('hybrid embedding retrieves a semantic-only match', async (t) => {
  const f = fixture(t);
  const h = createKnowledgeHub({
    unit: f.unit,
    embed: async (input) => input.map((_, i) => (i === 0 || i === 1 ? [1, 0] : [0, 1])),
  });
  const r = await h.search({ query: 'xyzzy', entities: [A] });
  assert.equal(r.mode, 'hybrid');
  assert.equal(r.hits.length, 1);
});
test('source invalidation during asynchronous embedding fails closed', async (t) => {
  const f = fixture(t);
  const h = createKnowledgeHub({
    unit: f.unit,
    embed: async (input) => {
      f.put(A, [], '2');
      return input.map(() => [1, 0]);
    },
  });
  await assert.rejects(h.search({ query: 'material', entities: [A] }), {
    code: 'KNOWLEDGE_CHANGED_RETRY',
  });
});
test('profile excludes unusable graph edges and states incompleteness', (t) => {
  const f = fixture(t);
  f.setGraph({
    edges: [
      { id: '1', version: '1', usable: true, evidence: [{}] },
      { id: '2', usable: false, evidence: [{}] },
    ],
    has_more: true,
  });
  const r = createKnowledgeHub({ unit: f.unit }).profile({ entity: A });
  assert.equal(r.ready, false);
  assert.equal(r.relationships.length, 1);
  assert.equal(r.relationships_limited, true);
});
test('comparison preserves values from separate sources and missing fields', (t) => {
  const f = fixture(t);
  const h = createKnowledgeHub({ unit: f.unit });
  const r = h.compare({ entities: [A, B], field: 'product.material' });
  assert.equal(r.status, 'comparable_statements');
  assert.equal(r.rows[1].facts[0].value, 'Aluminum');
  assert.equal(
    h.compare({ entities: [A, B], field: 'product.customization' }).status,
    'insufficient_evidence',
  );
});
test('demand idempotency and actor/tenant isolation', (t) => {
  const f = fixture(t);
  const o = f.open();
  const first = o.request(req());
  assert.equal(o.request(req()).id, first.id);
  assert.throws(() => o.request({ ...req(), question: 'different' }), {
    code: 'REQUEST_ID_CONFLICT',
  });
  assert.throws(() => f.open('other').status({ id: first.id }), { code: 'DEMAND_NOT_FOUND' });
  assert.throws(() => f.open('sales', { enterpriseId: 'other' }).status({ id: first.id }), {
    code: 'DEMAND_NOT_FOUND',
  });
});
test('dispatcher coalesces entity jobs and enforces persistent daily budget', (t) => {
  const f = fixture(t);
  const o = f.open('sales', { dailyLearn: 1 });
  o.request(req());
  o.request(req(A, 'r2'));
  o.request(req(B, 'r3'));
  o.tick();
  assert.equal(f.jobMap.size, 1);
  assert.equal(o.metrics().budget.learn_dispatch.used, 1);
  const reopened = f.open('sales', { dailyLearn: 1 });
  reopened.tick();
  assert.equal(f.jobMap.size, 1);
  assert.equal(reopened.list().find((r) => r.entity === B).status, 'pending');
});
test('crash after enqueue and before receipt replays the same job key', (t) => {
  const f = fixture(t);
  const o = f.open();
  const r = o.request(req());
  const enqueue = f.jobs.enqueue;
  let once = true;
  f.jobs.enqueue = (args) => {
    const j = enqueue(args);
    if (once) {
      once = false;
      throw Error('simulated crash');
    }
    return j;
  };
  o.tick();
  assert.equal(o.status({ id: r.id }).status, 'reserved');
  f.open().tick();
  assert.equal(f.jobMap.size, 1);
  assert.equal(o.status({ id: r.id }).status, 'dispatched');
});
test('confirmed evidence fulfills a field request and later withdrawal is visible', (t) => {
  const f = fixture(t);
  const o = f.open();
  const r = o.request(req());
  o.tick();
  f.put(A, [f.fact('c', 'product.lead_time', '14 days')], '2');
  o.tick();
  assert.equal(o.status({ id: r.id }).current_evidence_available, true);
  f.put(A, [], '3');
  assert.equal(o.status({ id: r.id }).current_evidence_available, false);
  o.tick();
  assert.equal(o.status({ id: r.id }).status, 'needs_review');
});
test('failed job stops in review instead of unlimited redispatch', (t) => {
  const f = fixture(t);
  const o = f.open();
  const r = o.request(req());
  o.tick();
  f.jobMap.values().next().value.status = 'failed';
  o.tick();
  assert.equal(o.status({ id: r.id }).status, 'needs_review');
  o.tick();
  assert.equal(f.jobMap.size, 1);
});
test('embedding budget survives reopen and counts attempts', (t) => {
  const f = fixture(t);
  f.open('sales', { dailyEmbed: 1 }).reserveEmbedding();
  assert.throws(() => f.open('sales', { dailyEmbed: 1 }).reserveEmbedding(), {
    code: 'EMBEDDING_BUDGET_EXHAUSTED',
  });
});
test('external embedding is explicit opt-in and validates response ordering', async (t) => {
  const f = fixture(t);
  const o = f.open();
  const env = { KI_HUB_EMBED_KEY: 'dummy', KI_HUB_EMBED_MODEL: 'model' };
  assert.throws(() => configuredEmbedder(env, o), { code: 'EMBEDDING_CONSENT_REQUIRED' });
  let called = 0;
  const e = configuredEmbedder(
    { ...env, KI_HUB_ALLOW_EXTERNAL_EMBEDDING: 'yes' },
    o,
    async (url, options) => {
      called++;
      assert.equal(url, 'https://api.openai.com/v1/embeddings');
      assert.equal(options.redirect, 'error');
      return new Response(
        JSON.stringify({
          data: [
            { index: 1, embedding: [0, 1] },
            { index: 0, embedding: [1, 0] },
          ],
        }),
      );
    },
  );
  assert.deepEqual(await e(['a', 'b']), [
    [1, 0],
    [0, 1],
  ]);
  assert.equal(called, 1);
  assert.equal(o.metrics().budget.embedding_attempt.used, 1);
});
test('consistent SQLite backup and restore include committed WAL data', (t) => {
  const f = fixture(t);
  const o = f.open();
  const r = o.request(req());
  const backup = join(f.dir, 'backup');
  const m = backupDatabase(f.db, backup);
  const target = join(f.dir, 'restored.sqlite');
  assert.equal(restoreDatabase(backup, target).sha256, m.sha256);
  const db = new DatabaseSync(target);
  try {
    assert.equal(db.prepare('SELECT id FROM kh_demands').get().id, r.id);
  } finally {
    db.close();
  }
  assert.throws(() => restoreDatabase(backup, target));
});
test('tampered backup and dirty restore destination are rejected', (t) => {
  const f = fixture(t);
  f.open();
  const backup = join(f.dir, 'backup');
  backupDatabase(f.db, backup);
  const target = join(f.dir, 'restored.sqlite');
  writeFileSync(target + '-wal', 'stale');
  assert.throws(() => restoreDatabase(backup, target), { code: 'RESTORE_DESTINATION_NOT_CLEAN' });
  appendFileSync(join(backup, 'knowledge.sqlite'), 'tamper');
  assert.throws(() => restoreDatabase(backup, join(f.dir, 'another.sqlite')), {
    code: 'BACKUP_HASH_MISMATCH',
  });
});
test('MCP stdio handshake, reader role, and tool calls', async (t) => {
  const f = fixture(t);
  const h = createKnowledgeHub({ unit: f.unit });
  const dispatch = createMcpDispatcher({ hub: h, operations: f.open() });
  const messages = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'knowledge_search', arguments: { query: '材质', entities: [A] } },
    },
    {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'learning_request', arguments: req() },
    },
  ];
  let out = '';
  await runStdio(
    dispatch,
    Readable.from(messages.map((m) => JSON.stringify(m) + '\n')),
    new Writable({
      write(chunk, _enc, cb) {
        out += chunk;
        cb();
      },
    }),
  );
  const r = out.trim().split('\n').map(JSON.parse);
  assert.equal(r.length, 4);
  assert.equal(r[0].result.protocolVersion, '2025-06-18');
  assert.equal(r[1].result.tools.length, 5);
  assert.equal(JSON.parse(r[2].result.content[0].text).hits[0].value, '316 stainless steel');
  assert.equal(r[3].error.code, -32602);
});
test('MCP requester has only scoped demand mutations and no administrative tools', async (t) => {
  const f = fixture(t);
  const d = createMcpDispatcher({
    hub: createKnowledgeHub({ unit: f.unit }),
    operations: f.open(),
    allowRequests: true,
  });
  await d({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18' },
  });
  await d({ jsonrpc: '2.0', method: 'notifications/initialized' });
  const list = await d({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  assert.equal(list.result.tools.length, 8);
  assert.ok(!list.result.tools.some((x) => /backup|tick|restore/.test(x.name)));
  const r = await d({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'learning_request', arguments: req() },
  });
  assert.equal(JSON.parse(r.result.content[0].text).status, 'pending');
});
test('stdio bounds unfinished frames and recovers with split UTF-8 and CRLF messages', async () => {
  let output = '';
  const seen = [];
  const frame = Buffer.from(JSON.stringify({ text: '材质', id: 1 }) + '\r\n');
  const hanOffset = frame.indexOf(Buffer.from('材'));
  const chunks = [
    ...Array.from({ length: 20 }, () => Buffer.alloc(32768, 65)),
    Buffer.from('\n'),
    frame.subarray(0, hanOffset + 1),
    frame.subarray(hanOffset + 1),
    Buffer.from(JSON.stringify({ id: 2 })),
  ];
  await runStdio(
    async (message) => {
      seen.push(message);
      return { id: message.id, result: message.text ?? 'ok' };
    },
    Readable.from(chunks),
    new Writable({
      write(chunk, _encoding, callback) {
        output += chunk;
        callback();
      },
    }),
  );
  const responses = output.trim().split('\n').map(JSON.parse);
  assert.equal(responses.length, 3);
  assert.equal(responses[0].error.code, -32600);
  assert.equal(responses[1].result, '材质');
  assert.equal(responses[2].id, 2);
  assert.deepEqual(seen, [{ text: '材质', id: 1 }, { id: 2 }]);
});
test('automatic discovery is bounded and idempotent across repeated planning', (t) => {
  const f = fixture(t);
  f.unit.entities = () => [f.snapshots.get(A).entity];
  f.unit.questions = () => ({
    questions: [
      {
        id: 'q1',
        reason: 'missing',
        field: 'product.lead_time',
        question: 'When can this ship?',
        priority: 55,
      },
      {
        id: 'q2',
        reason: 'conflict',
        field: 'product.material',
        question: 'Review conflict',
        priority: 100,
      },
    ],
  });
  const o = f.open();
  const a = o.discover({ limit: 1 });
  const b = o.discover({ limit: 1 });
  assert.equal(a[0].id, b[0].id);
  assert.equal(o.list().length, 1);
  assert.equal(a[0].field, 'product.lead_time');
});
test('repeated discovery advances beyond existing high-priority demands', (t) => {
  const f = fixture(t);
  f.unit.questions = (entity) => ({
    questions:
      entity === A
        ? ['lead_time', 'moq', 'application'].map((field, i) => ({
            id: `q${i}`,
            reason: 'missing',
            field: `product.${field}`,
            question: `Supply ${field}`,
            priority: 90 - i * 10,
          }))
        : [],
  });
  const o = f.open();
  const selected = Array.from({ length: 3 }, () => o.discover({ limit: 1 })[0]);
  assert.equal(new Set(selected.map((r) => r.id)).size, 3);
  assert.equal(o.list().length, 3);
  o.discover({ limit: 1 });
  assert.equal(o.list().length, 3);
});
test('budget-blocked admissions do not starve completed dispatched jobs', (t) => {
  const f = fixture(t);
  const o = f.open('sales', { dailyLearn: 1 });
  const dispatched = o.request(req(A, 'first'));
  o.tick({ limit: 1 });
  const blocked = o.request(req(B, 'blocked'));
  f.jobMap.values().next().value.status = 'succeeded';
  o.tick({ limit: 1 });
  assert.equal(o.status({ id: blocked.id }).status, 'pending');
  assert.equal(o.status({ id: dispatched.id }).status, 'needs_review');
  assert.equal(f.jobMap.size, 1);
});
test('two-edge trace preserves evidence without inventing a transitive assertion', (t) => {
  const f = fixture(t);
  const C = 'company:C';
  f.put(C, []);
  const node = (key) => ({ kind: 'entity', key });
  const edge = (id, from, to) => ({
    id,
    version: '1',
    usable: true,
    subject: node(from),
    object: node(to),
    predicate: 'relation',
    evidence: [{ source_evidence: [{ quote: 'original' }] }],
  });
  f.setGraph({ version: '1', edges: [edge('e1', A, B), edge('e2', B, C)] });
  const h = createKnowledgeHub({ unit: f.unit });
  const r = h.trace({ from: A, via: B, to: C });
  assert.equal(r.status, 'supported_path');
  assert.equal(r.first.edges[0].evidence[0].source_evidence[0].quote, 'original');
  assert.equal(h.trace({ from: C, via: B, to: A }).status, 'insufficient_evidence');
});
