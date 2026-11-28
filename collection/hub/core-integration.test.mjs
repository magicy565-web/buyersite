import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createKnowledgeUnit } from '../unit/index.mjs';
import { openJobStore } from '../unit/jobs.mjs';
import { createUnitWorker } from '../unit/worker.mjs';
import { createFixtureProvider } from '../unit/evaluation.mjs';
import { createKnowledgeHub } from './knowledge.mjs';
import { openHubOperations } from './operations.mjs';

test('hub consumes only confirmed core facts and shares the real durable worker queue', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'hub-core-'));
  const databasePath = join(directory, 'knowledge.sqlite');
  const principal = { enterpriseId: 'hub-core-test', actorId: 'reviewer' };
  const jobs = openJobStore({ databasePath, enterpriseId: principal.enterpriseId });
  const createUnit = (extra = {}) => createKnowledgeUnit({
    databasePath, principal, jobs, provider: createFixtureProvider(), ...extra,
  });
  const unit = createUnit();
  const worker = createUnitWorker({ jobs, createUnit, workerId: 'hub-test-worker' });
  const operations = openHubOperations({
    databasePath, enterpriseId: principal.enterpriseId, actorId: 'sales', unit, jobs,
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
    filename: 'catalogue.txt', media_type: 'text/plain',
    base64: Buffer.from('型号：A1\n材质：304 钢').toString('base64'),
    request_id: 'catalogue', entity,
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
    request_id: 'material', entity: entityKey, field: 'product.material', question: 'Material?',
  });
  const missing = operations.request({
    request_id: 'lead-time', entity: entityKey, field: 'product.lead_time', question: 'Lead time?',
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
