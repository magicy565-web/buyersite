import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { KnowledgeError, sha256 } from '../agent/contracts.mjs';
import { createOpenAIProvider } from '../agent/provider.mjs';
import { createFixtureProvider } from './evaluation.mjs';
import { createKnowledgeUnit } from './index.mjs';
import { openJobStore } from './jobs.mjs';
import { openUnitState } from './state.mjs';
import { createUnitWorker } from './worker.mjs';

const principal = { enterpriseId: 'diagnostics-integration', actorId: 'reviewer' };
const entity = { type: 'product', id: 'A1', label: 'A1' };
const requirements = [
  {
    field: 'product.material',
    label: '材质',
    priority: 90,
    question: '产品材质是什么？',
    why: '核对材质。',
    requested_materials: ['规格表'],
  },
];

function setup(t, options = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'buyersite-diagnostics-integration-'));
  const databasePath = join(directory, 'knowledge.sqlite');
  const jobs = openJobStore({ databasePath, enterpriseId: principal.enterpriseId });
  const createUnit = (extra) =>
    createKnowledgeUnit({
      databasePath,
      principal,
      jobs,
      requirements,
      provider: createFixtureProvider(),
      ...options,
      ...extra,
    });
  let unit = createUnit();
  const worker = createUnitWorker({ jobs, createUnit, workerId: 'diagnostic-worker' });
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
    databasePath,
    restart() {
      unit.close();
      unit = createUnit();
      return unit;
    },
  };
}

function scopedLibrary() {
  const id = 'doc_12345678-1234-1234-1234-123456789abc';
  const source_id = `library:${id}`;
  const bytes = Buffer.from('型号：A1\n材质：铝合金');
  let denied = false;
  let wrongEnterprise = false;
  let reads = 0;
  return {
    deny() {
      denied = true;
    },
    authorize() {
      denied = false;
    },
    mismatch() {
      wrongEnterprise = true;
    },
    get reads() {
      return reads;
    },
    library: {
      async listDocuments() {
        if (denied)
          throw new KnowledgeError('LIBRARY_AUTH_REQUIRED', 'Synthetic expired authorization');
        return [
          {
            source_id,
            document_id: id,
            enterprise_id: wrongEnterprise ? 'different-enterprise' : principal.enterpriseId,
            revision: '1',
            document_revision: 1,
            title: 'spec',
            review_state: 'verified',
            has_file: false,
            has_inline_text: true,
          },
        ];
      },
      async readDocument({ entity: target }) {
        reads += 1;
        return {
          source_id,
          revision: '1',
          document_revision: 1,
          enterprise_id: principal.enterpriseId,
          entity: target,
          filename: 'spec.txt',
          media_type: 'text/plain',
          sha256: sha256(bytes),
          bytes,
          review_state: 'verified',
          is_current_version: true,
        };
      },
    },
  };
}

async function confirmRemoteMaterial(app) {
  app.unit.registerEntity({ entity });
  await app.unit.sync();
  const fact = app.unit.knowledge(entity).facts.find((row) => row.field === 'product.material');
  app.unit.review({ entity, fact_id: fact.id, action: 'confirm' });
  assert.equal(app.unit.consumerKnowledge(entity).facts.length, 1);
}

test('a diagnostic authorization failure immediately suspends consumer facts and learning memory until an authorized reread', async (t) => {
  const source = scopedLibrary();
  const app = setup(t, { library: source.library });
  await confirmRemoteMaterial(app);
  const initialReads = source.reads;
  source.deny();
  const report = await app.unit.diagnose();
  const libraryCheck = report.processors.find((row) => row.capability === 'library');
  assert.equal(libraryCheck.reachable, false);
  assert.equal(libraryCheck.capability_verified, false);
  assert.equal(app.unit.consumerKnowledge(entity).facts.length, 0);
  assert.equal(app.unit.knowledge(entity).learning.confirmed_facts.length, 0);
  assert.equal(
    source.reads,
    initialReads,
    'A diagnostic inventories metadata without downloading source bytes.',
  );
  app.restart();
  assert.equal(
    app.unit.consumerKnowledge(entity).facts.length,
    0,
    'Suspension survives a process restart.',
  );
  source.authorize();
  await app.unit.diagnose();
  assert.equal(
    app.unit.consumerKnowledge(entity).facts.length,
    0,
    'A successful inventory does not replace an authorized source reread.',
  );
  await app.unit.sync();
  assert.ok(source.reads > initialReads);
  assert.equal(app.unit.consumerKnowledge(entity).facts.length, 1);
});

test('diagnostics apply enterprise scope validation before reporting a successful library connection', async (t) => {
  const source = scopedLibrary();
  const app = setup(t, { library: source.library });
  await confirmRemoteMaterial(app);
  source.mismatch();
  const report = await app.unit.diagnose();
  const libraryCheck = report.processors.find((row) => row.capability === 'library');
  assert.equal(libraryCheck.verification, 'failed');
  assert.equal(libraryCheck.capability_verified, false);
  assert.equal(app.unit.consumerKnowledge(entity).facts.length, 0);
  assert.equal(app.unit.knowledge(entity).learning.confirmed_facts.length, 0);
});

test(
  'one durable learn job records more than 100 real provider invocations despite the bounded in-memory window',
  { timeout: 30000 },
  async (t) => {
    const model = 'synthetic-metering-model';
    let calls = 0;
    // Only HTTP is mocked. Queue, leases, unit, provider telemetry and SQLite are real.
    const provider = createOpenAIProvider({
      apiKey: 'synthetic-metering-key-not-live',
      model,
      pricing: { [model]: { currency: 'USD', input_per_million: 1, output_per_million: 2 } },
      fetchImpl: async () => {
        calls += 1;
        return new Response(
          JSON.stringify({
            status: 'completed',
            output: [
              {
                type: 'message',
                content: [{ type: 'output_text', text: '{"facts":[],"questions":[]}' }],
              },
            ],
            usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120 },
          }),
          { headers: { 'Content-Type': 'application/json' } },
        );
      },
    });
    const app = setup(t, { provider });
    app.unit.registerEntity({ entity });
    for (let index = 0; index < 105; index += 1) {
      const upload = await app.unit.upload({
        filename: `source-${index}.txt`,
        media_type: 'text/plain',
        base64: Buffer.from(`型号：A1\n资料编号：${index}`).toString('base64'),
        entity,
        request_id: `source-${index}`,
      });
      app.jobs.cancel(upload.job.id);
    }
    const job = app.jobs.enqueue({
      kind: 'learn',
      args: { entity },
      idempotencyKey: 'long-learn-fixture',
    });
    const outcome = await app.worker.runOnce();
    assert.equal(outcome.id, job.id);
    assert.equal(outcome.status, 'succeeded');
    assert.equal(outcome.result.processed, 105);
    assert.deepEqual(outcome.result.errors, []);
    assert.equal(calls, 105);
    assert.equal(provider.getMetrics().retained_invocations, 100);
    const metrics = app.unit.diagnostics().metrics;
    assert.equal(
      metrics.total_invocations,
      105,
      'All completed calls survive, including those evicted from the provider window.',
    );
    assert.equal(metrics.retained_invocations, 100);
    assert.equal(new Set(metrics.invocations.map((row) => row.id)).size, 100);
    const aggregate = metrics.by_model_and_currency.find(
      (row) => row.model === model && row.currency === 'USD',
    );
    assert.equal(aggregate.invocations, 105);
    assert.equal(aggregate.input_tokens, 10500);
    assert.equal(aggregate.output_tokens, 2100);
    assert.ok(Math.abs(aggregate.estimated_cost - 105 * 0.00014) < 1e-10);
    app.restart();
    assert.equal(app.unit.diagnostics().metrics.total_invocations, 105);
    const repeated = app.jobs.enqueue({
      kind: 'learn',
      args: { entity },
      idempotencyKey: 'no-new-work-fixture',
    });
    const repeatedOutcome = await app.worker.runOnce();
    assert.equal(repeatedOutcome.id, repeated.id);
    assert.equal(repeatedOutcome.status, 'succeeded');
    assert.equal(repeatedOutcome.result.processed, 0);
    assert.equal(calls, 105);
    assert.equal(
      app.unit.diagnostics().metrics.total_invocations,
      105,
      'Repeated final snapshots are deduplicated by invocation ID.',
    );
  },
);

test('overlapping metric snapshots deduplicate by invocation ID without collapsing identical real calls', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'buyersite-metric-dedup-'));
  const options = { databasePath: join(directory, 'knowledge.sqlite'), ...principal };
  let state = openUnitState(options);
  t.after(() => {
    state.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const event = {
    operation: 'extraction',
    model: 'fixture-model',
    started_at: '2026-11-29T00:00:00Z',
    outcome: 'succeeded',
    reachable: true,
    latency_ms: 2,
    usage: { input_tokens: 100, output_tokens: 20 },
    estimated_cost: { currency: 'USD', amount: 0.001 },
  };
  state.saveMetrics({
    invocations: [
      { ...event, id: 'first' },
      { ...event, id: 'second' },
    ],
  });
  state.saveMetrics({
    invocations: [
      { ...event, id: 'second' },
      { ...event, id: 'third' },
    ],
  });
  state.close();
  state = openUnitState(options);
  state.saveMetrics({
    invocations: [
      { ...event, id: 'first' },
      { ...event, id: 'third' },
    ],
  });
  const metrics = state.metrics();
  assert.equal(metrics.total_invocations, 3);
  assert.equal(metrics.by_model_and_currency[0].input_tokens, 300);
  assert.equal(metrics.by_model_and_currency[0].output_tokens, 60);
  assert.ok(Math.abs(metrics.by_model_and_currency[0].estimated_cost - 0.003) < 1e-12);
});
