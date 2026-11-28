import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { createKnowledgeUnit } from '../unit/index.mjs';
import { openJobStore } from '../unit/jobs.mjs';
import { createUnitWorker } from '../unit/worker.mjs';
import { createFixtureProvider } from '../unit/evaluation.mjs';
import { createKnowledgeHub } from './knowledge.mjs';
import { openHubOperations, backupDatabase, restoreDatabase } from './operations.mjs';
import { runHub } from './cli.mjs';

test('hub consumes only confirmed core facts and shares the real durable worker queue', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'hub-core-'));
  const databasePath = join(directory, 'knowledge.sqlite');
  const principal = { enterpriseId: 'hub-core-test', actorId: 'reviewer' };
  const jobs = openJobStore({ databasePath, enterpriseId: principal.enterpriseId });
  const createUnit = (extra = {}) =>
    createKnowledgeUnit({
      databasePath,
      principal,
      jobs,
      provider: createFixtureProvider(),
      ...extra,
    });
  const unit = createUnit();
  const worker = createUnitWorker({ jobs, createUnit, workerId: 'hub-test-worker' });
  const operations = openHubOperations({
    databasePath,
    enterpriseId: principal.enterpriseId,
    actorId: 'sales',
    unit,
    jobs,
  });
  t.after(async () => {
    await worker.stop();
    operations.close();
    unit.close();
    jobs.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const entity = { type: 'product', id: 'A1', label: 'A1' };
  const entityKey = 'product:A1';
  unit.registerEntity({ entity });
  const upload = await unit.upload({
    filename: 'catalogue.txt',
    media_type: 'text/plain',
    base64: Buffer.from('型号：A1\n材质：304 钢').toString('base64'),
    request_id: 'catalogue',
    entity,
  });
  await worker.runOnce();
  const hub = createKnowledgeHub({ unit });
  assert.equal((await hub.search({ query: '材质', entities: [entityKey] })).hits.length, 0);
  const material = unit.knowledge(entity).facts.find((f) => f.field === 'product.material');
  assert.ok(material);
  unit.review({ entity, fact_id: material.id, action: 'confirm', reason: 'Checked evidence' });
  const found = await hub.ask({ query: '材质', entities: [entityKey] });
  assert.equal(found.statements[0].value, '304 钢');
  const existing = operations.request({
    request_id: 'material',
    entity: entityKey,
    field: 'product.material',
    question: 'Material?',
  });
  const missing = operations.request({
    request_id: 'lead-time',
    entity: entityKey,
    field: 'product.lead_time',
    question: 'Lead time?',
  });
  operations.tick();
  assert.equal(operations.status({ id: existing.id }).status, 'evidence_available');
  const dispatched = operations.status({ id: missing.id });
  assert.equal(dispatched.status, 'dispatched');
  assert.equal(jobs.getJob(dispatched.job_id).kind, 'learn');
  assert.equal(jobs.getJob(dispatched.job_id).args.entity, entityKey);
  await worker.runOnce();
  unit.retire({ source_id: upload.source.source_id, reason: 'Obsolete' });
  assert.equal(operations.status({ id: existing.id }).current_evidence_available, false);
  assert.equal((await hub.search({ query: '材质', entities: [entityKey] })).hits.length, 0);
});

test('real graph, host MCP process, and restored knowledge preserve evidence and withdrawals', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'hub-graph-'));
  const databasePath = join(directory, 'knowledge.sqlite');
  const principal = { enterpriseId: 'hub-graph-test', actorId: 'reviewer' };
  const jobs = openJobStore({ databasePath, enterpriseId: principal.enterpriseId });
  const provider = {
    async extract({ entity, segments }) {
      const field =
        entity.type === 'company' ? 'company.manufactured_products' : 'product.material';
      return {
        facts: [
          {
            field,
            value: segments[0].text,
            confidence: 1,
            evidence: [{ segment_id: segments[0].id, quote: segments[0].text }],
          },
        ],
        questions: [],
      };
    },
  };
  const createUnit = (extra = {}) =>
    createKnowledgeUnit({ databasePath, principal, jobs, provider, ...extra });
  const unit = createUnit();
  const worker = createUnitWorker({ jobs, createUnit, workerId: 'hub-graph-worker' });
  t.after(async () => {
    await worker.stop();
    unit.close();
    jobs.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const company = { type: 'company', id: 'factory', label: 'Example Factory' };
  const product = { type: 'product', id: 'A1', label: 'A1' };
  const companyKey = 'company:factory',
    productKey = 'product:A1';
  for (const entity of [company, product]) unit.registerEntity({ entity });
  async function ingest(entity, text) {
    const upload = await unit.upload({
      filename: `${entity.id}.txt`,
      media_type: 'text/plain',
      base64: Buffer.from(text).toString('base64'),
      request_id: entity.id,
      entity,
    });
    await worker.runOnce();
    const fact = unit.knowledge(entity).facts[0];
    assert.ok(fact);
    unit.review({
      entity,
      fact_id: fact.id,
      action: 'confirm',
      reason: 'Synthetic evidence checked',
    });
    return { upload, fact };
  }
  const manufacture = await ingest(
    company,
    'Manufactures A1 standard shell only; purchased hardware excluded.',
  );
  const material = await ingest(
    product,
    'Aluminum shell; stainless fasteners are supplied separately.',
  );
  const proposal = unit.graph.propose({
    subject: company,
    predicate: 'manufactures',
    object: product,
    evidence: [{ entity: company, fact_id: manufacture.fact.id }],
    reason: 'Preserve the stated manufacturing scope',
  });
  const hub = createKnowledgeHub({ unit });
  const descriptor = hub
    .profile({ entity: productKey })
    .relationships.find((r) => r.predicate === 'describes_material');
  assert.equal(descriptor.object.kind, 'statement');
  const traceArgs = { from: companyKey, via: productKey, to: descriptor.object.key };
  assert.equal(hub.trace(traceArgs).status, 'insufficient_evidence');
  unit.graph.review({
    id: proposal.id,
    action: 'confirm',
    reason: 'Explicitly reviewed limited scope',
  });
  const trace = hub.trace(traceArgs);
  assert.equal(trace.status, 'supported_path');
  assert.equal(trace.first.edges[0].statements[0], manufacture.fact.value);
  assert.equal(trace.second.edges[0].object.label, material.fact.value);
  assert.equal(trace.second.edges[0].evidence[0].fact_id, material.fact.id);
  assert.throws(() => hub.trace({ ...traceArgs, to: 'material:invented' }), {
    code: 'INVALID_ENTITY',
  });
  assert.equal(
    hub.trace({ ...traceArgs, to: `material:${'0'.repeat(32)}` }).status,
    'insufficient_evidence',
  );

  const messages = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'knowledge_trace', arguments: traceArgs },
    },
  ];
  let output = '';
  await runHub({
    args: ['mcp'],
    env: {
      KI_DATABASE_PATH: databasePath,
      KI_ENTERPRISE_ID: principal.enterpriseId,
      KI_HUB_ACTOR_ID: 'reader',
      KI_HUB_ROLE: 'reader',
    },
    input: Readable.from(messages.map((m) => JSON.stringify(m) + '\n')),
    output: new Writable({
      write(chunk, _encoding, callback) {
        output += chunk;
        callback();
      },
    }),
  });
  const responses = output.trim().split('\n').map(JSON.parse);
  assert.equal(JSON.parse(responses[1].result.content[0].text).status, 'supported_path');

  const backupPath = join(directory, 'backup');
  backupDatabase(databasePath, backupPath);
  const restoredPath = join(directory, 'restored.sqlite');
  restoreDatabase(backupPath, restoredPath);
  const restoredJobs = openJobStore({
    databasePath: restoredPath,
    enterpriseId: principal.enterpriseId,
  });
  const restored = createKnowledgeUnit({
    databasePath: restoredPath,
    principal,
    jobs: restoredJobs,
  });
  try {
    const restoredHub = createKnowledgeHub({ unit: restored });
    assert.equal(restoredHub.trace(traceArgs).status, 'supported_path');
    assert.equal(
      restoredHub.profile({ entity: productKey }).facts[0].evidence[0].source_id,
      material.upload.source.source_id,
    );
  } finally {
    restored.close();
    restoredJobs.close();
  }

  unit.retire({
    source_id: material.upload.source.source_id,
    reason: 'Superseded synthetic document',
  });
  assert.equal(
    hub
      .profile({ entity: productKey })
      .relationships.some((r) => r.predicate === 'describes_material'),
    false,
  );
  assert.equal(hub.trace(traceArgs).status, 'insufficient_evidence');
  assert.equal((await hub.search({ query: 'material', entities: [productKey] })).hits.length, 0);
});
