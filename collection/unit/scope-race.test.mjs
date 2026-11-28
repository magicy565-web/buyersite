import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createInformationAgent } from '../agent/index.mjs';
import { KnowledgeError } from '../agent/contracts.mjs';
import { openUnitState } from './state.mjs';

const principal = { enterpriseId: 'scope-race-fixture', actorId: 'scope-reviewer' };
const entity = { type: 'product', id: 'scope-fixture', label: 'Scope fixture' };
const source = { source_id: 'fixture:two-models', revision: '1', entity };

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

async function setupRace(t) {
  const directory = mkdtempSync(join(tmpdir(), 'buyersite-scope-race-'));
  const databasePath = join(directory, 'knowledge.sqlite');
  const entered = [deferred(), deferred()];
  const release = [deferred(), deferred()];
  const agents = [0, 1].map((index) =>
    createInformationAgent({
      databasePath,
      principal,
      provider: {
        async extract({ segments }) {
          entered[index].resolve();
          await release[index].promise;
          const segment = segments[0];
          return {
            facts: [
              {
                field: 'product.model',
                value: segment.text.trim(),
                confidence: 0.9,
                evidence: [{ segment_id: segment.id, quote: segment.text.trim() }],
              },
            ],
            questions: [],
          };
        },
      },
    }),
  );
  t.after(() => {
    for (const gate of release) gate.resolve();
    for (const agent of agents) agent.close();
    rmSync(directory, { recursive: true, force: true });
  });
  await agents[0].ingestAsset(
    {
      ...source,
      enterprise_id: principal.enterpriseId,
      filename: 'models.txt',
      media_type: 'text/plain',
      bytes: Buffer.from('A100\n' + '\n'.repeat(79) + 'B200'),
      source_kind: 'upload',
    },
    { analyze: false },
  );
  const first = agents[0].analyzeSource({ ...source, segment_ids: ['l1-80'] });
  await entered[0].promise;
  const second = agents[1].analyzeSource({ ...source, segment_ids: ['l81-81'] });
  await entered[1].promise;
  return { agents, release, first, second };
}

test(
  'concurrent first analyses cannot commit disjoint scopes after both providers have started',
  { timeout: 5000 },
  async (t) => {
    const app = await setupRace(t);
    const rejected = assert.rejects(app.second, { code: 'SEGMENT_SCOPE_LOCKED' });
    app.release[0].resolve();
    assert.equal((await app.first).status, 'analyzed');
    app.release[1].resolve();
    await rejected;
    const details = app.agents[0].inspectSource({ ...source, includeSegments: true });
    assert.deepEqual(details.analysis.segment_scope, ['l1-80']);
    assert.equal(details.analysis.status, 'analyzed');
    assert.deepEqual(
      app.agents[0]
        .getKnowledge({ entity })
        .facts.map((fact) => ({ value: fact.value, segment_id: fact.evidence[0].segment_id })),
      [{ value: 'A100', segment_id: 'l1-80' }],
    );
  },
);

test(
  'late provider failure for another scope cannot overwrite the winning analysis or its facts',
  { timeout: 5000 },
  async (t) => {
    const app = await setupRace(t);
    const rejected = assert.rejects(app.second, { code: 'SEGMENT_SCOPE_LOCKED' });
    app.release[0].resolve();
    await app.first;
    const before = app.agents[0].inspectSource(source).analysis;
    app.release[1].reject(new KnowledgeError('PROVIDER_HTTP_ERROR', 'Synthetic provider failure'));
    await rejected;
    assert.deepEqual(app.agents[1].inspectSource(source).analysis, before);
    assert.equal(app.agents[1].getKnowledge({ entity }).facts.length, 1);
    assert.equal(app.agents[1].getKnowledge({ entity }).facts[0].value, 'A100');
  },
);

test(
  'a committed failed attempt also prevents a concurrent different scope from becoming authoritative',
  { timeout: 5000 },
  async (t) => {
    const app = await setupRace(t);
    const firstRejected = assert.rejects(app.first, { code: 'PROVIDER_HTTP_ERROR' });
    const secondRejected = assert.rejects(app.second, { code: 'SEGMENT_SCOPE_LOCKED' });
    app.release[0].reject(new KnowledgeError('PROVIDER_HTTP_ERROR', 'Synthetic provider failure'));
    await firstRejected;
    app.release[1].resolve();
    await secondRejected;
    const analysis = app.agents[0].inspectSource(source).analysis;
    assert.deepEqual(analysis.segment_scope, ['l1-80']);
    assert.equal(analysis.status, 'analysis_failed');
    assert.equal(analysis.error_code, 'PROVIDER_HTTP_ERROR');
    assert.deepEqual(app.agents[0].getKnowledge({ entity }).facts, []);
  },
);

test('durable binding scope is immutable across state connections while equivalent scopes remain idempotent', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'buyersite-binding-scope-'));
  const options = { databasePath: join(directory, 'knowledge.sqlite'), ...principal };
  const first = openUnitState(options);
  const second = openUnitState(options);
  t.after(() => {
    first.close();
    second.close();
    rmSync(directory, { recursive: true, force: true });
  });
  first.putEntity({ entity });
  assert.deepEqual(
    second.bindings(source.source_id, source.revision),
    [],
    'The second connection initially has no binding.',
  );
  first.bind({ ...source, segment_ids: ['p1', 'p1-vision'] });
  assert.throws(() => second.bind({ ...source, segment_ids: ['p2'] }), {
    code: 'SEGMENT_SCOPE_LOCKED',
  });
  assert.throws(() => second.bind({ ...source, segment_ids: null }), {
    code: 'SEGMENT_SCOPE_LOCKED',
  });
  assert.doesNotThrow(() => second.bind({ ...source, segment_ids: ['p1-vision', 'p1'] }));
  assert.deepEqual(first.bindings(source.source_id, source.revision)[0].segment_ids, [
    'p1-vision',
    'p1',
  ]);
  assert.equal(first.bindings(source.source_id, source.revision).length, 1);
  assert.doesNotThrow(
    () => second.bind({ ...source, revision: '2', segment_ids: ['p2'] }),
    'A different immutable source revision has its own binding.',
  );
});
