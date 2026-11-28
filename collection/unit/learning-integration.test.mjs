import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createKnowledgeUnit } from './index.mjs';
import { openJobStore } from './jobs.mjs';
import { createUnitWorker } from './worker.mjs';
import { createFixtureProvider } from './evaluation.mjs';

const principal = { enterpriseId: 'learning-integration', actorId: 'reviewer' };
const product = { type: 'product', id: 'A1', label: 'A1' };
function setup(t, options = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'learning-integration-'));
  const databasePath = join(directory, 'knowledge.sqlite');
  const jobs = openJobStore({ databasePath, enterpriseId: principal.enterpriseId });
  const createUnit = (extra = {}) =>
    createKnowledgeUnit({
      databasePath,
      principal,
      jobs,
      provider: createFixtureProvider(),
      ...options,
      ...extra,
    });
  let unit = createUnit();
  const worker = createUnitWorker({ jobs, createUnit, workerId: 'integration-worker' });
  t.after(async () => {
    await worker.stop();
    unit.close();
    jobs.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return {
    get unit() {
      return unit;
    },
    jobs,
    worker,
    restart() {
      unit.close();
      unit = createUnit();
      return unit;
    },
  };
}
const file = (text, request_id, entity) => ({
  filename: 'catalogue.txt',
  media_type: 'text/plain',
  base64: Buffer.from(text).toString('base64'),
  request_id,
  entity,
});

test('per-entity learning goals survive restart without mixing company and product fields', (t) => {
  const app = setup(t);
  app.unit.registerEntity({ entity: product, profile_id: 'product.commercial', aliases: ['甲一'] });
  const company = { type: 'company', id: 'factory' };
  app.unit.registerEntity({ entity: company, profile_id: 'company.manufacturing' });
  assert(app.unit.questions(product).questions.every((q) => q.field.startsWith('product.')));
  assert(app.unit.questions(company).questions.every((q) => q.field.startsWith('company.')));
  assert(
    app.unit.questions(company).questions.some((q) => q.field === 'company.production_capacity'),
  );
  app.restart();
  assert.equal(app.unit.entities().find((e) => e.id === 'A1').profile_id, 'product.commercial');
  app.unit.registerEntity({ entity: product, profile_id: 'product.application' });
  assert.deepEqual(app.unit.entities().find((e) => e.id === 'A1').aliases, ['甲一']);
  assert.throws(
    () => app.unit.registerEntity({ entity: product, profile_id: 'company.overview' }),
    { code: 'PROFILE_ENTITY_MISMATCH' },
  );
});

test('multi-product material is scoped before extraction; graph evidence follows retirement', async (t) => {
  const app = setup(t);
  const other = { type: 'product', id: 'B2', label: 'B2' };
  app.unit.registerEntity({ entity: product });
  app.unit.registerEntity({ entity: other });
  const lines = [
    '型号：A1',
    '材质：304 钢',
    ...Array(78).fill('A1 页面说明'),
    '型号：B2',
    '材质：铝合金',
  ];
  const upload = await app.unit.upload(file(lines.join('\n'), 'multi'));
  await app.worker.runOnce();
  const detail = app.unit.inspectSource({
    source_id: upload.source.source_id,
    revision: upload.source.revision,
  });
  assert.equal(detail.parsed.segments.length, 2);
  const [first, second] = detail.parsed.segments;
  app.unit.assignSource({
    source_id: upload.source.source_id,
    revision: upload.source.revision,
    entity: product,
    segment_ids: [first.id],
  });
  app.unit.assignSource({
    source_id: upload.source.source_id,
    revision: upload.source.revision,
    entity: other,
    segment_ids: [second.id],
  });
  await app.worker.runOnce();
  await app.worker.runOnce();
  const facts = app.unit.knowledge(product).facts;
  assert.equal(facts.find((f) => f.field === 'product.material').value, '304 钢');
  assert.equal(
    app.unit.knowledge(other).facts.find((f) => f.field === 'product.material').value,
    '铝合金',
  );
  assert.throws(
    () =>
      app.unit.assignSource({
        source_id: upload.source.source_id,
        revision: upload.source.revision,
        entity: product,
        segment_ids: [second.id],
      }),
    { code: 'SEGMENT_SCOPE_LOCKED' },
  );
  const material = facts.find((f) => f.field === 'product.material');
  app.unit.review({
    entity: product,
    fact_id: material.id,
    action: 'confirm',
    reason: 'Checked source',
  });
  assert.equal(app.unit.graph.read({ entity: product }).edges.length, 1);
  app.unit.retire({ source_id: upload.source.source_id, reason: 'Obsolete catalogue' });
  assert.equal(app.unit.graph.read({ entity: product }).edges.length, 0);
});

test('interview reply survives restart, enters candidate review, and cannot self-confirm', async (t) => {
  const requirements = [
    {
      field: 'product.material',
      label: '材质',
      priority: 100,
      question: '材质是什么？',
      why: '核对材质',
      requested_materials: ['规格书'],
    },
  ];
  const app = setup(t, { requirements });
  app.unit.registerEntity({ entity: product });
  let session = await app.unit.interview.createSession({
    entity: product,
    request_id: 'new-session',
  });
  assert.equal(session.status, 'waiting_answer');
  const reply = {
    session_id: session.id,
    expected_version: session.version,
    question_id: session.current_question.id,
    text: '材质：304 钢',
    request_id: 'reply-once',
  };
  session = await app.unit.interview.reply(reply);
  assert.equal(session.status, 'processing');
  app.restart();
  const replay = await app.unit.interview.reply(reply);
  assert.equal(replay.id, session.id);
  assert.equal(app.jobs.listJobs().length, 1);
  await app.worker.runOnce();
  const fact = app.unit.knowledge(product).facts[0];
  assert.equal(fact.status, 'candidate');
  assert.equal(app.unit.consumerKnowledge(product).facts.length, 0);
  session = await app.unit.interview.advance({
    session_id: session.id,
    expected_version: replay.version,
  });
  assert.equal(session.status, 'waiting_review');
  app.unit.review({
    entity: product,
    fact_id: fact.id,
    action: 'confirm',
    reason: 'Checked reply',
  });
  session = await app.unit.interview.advance({
    session_id: session.id,
    expected_version: session.version,
  });
  assert.equal(session.status, 'completed');
  assert.equal(app.unit.consumerKnowledge(product).facts.length, 1);
  const memory = await app.unit.interview.learningMemory({ session_id: session.id });
  assert(memory);
});

test('evaluation reports persist through a real queued worker and restart', async (t) => {
  const app = setup(t);
  const job = app.jobs.enqueue({
    kind: 'evaluate',
    args: { mode: 'fixture' },
    idempotencyKey: 'eval',
  });
  await app.worker.runOnce();
  assert.equal(app.jobs.getJob(job.id).status, 'succeeded');
  app.restart();
  assert.equal(app.unit.evaluation().passed, 6);
  assert.equal(app.unit.evaluation().mode, 'fixture');
});
