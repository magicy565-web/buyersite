import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInformationAgent } from './index.mjs';
import { openKnowledgeStore } from './store.mjs';
import { runLibraryCycle } from './cycle.mjs';

const principal = { enterpriseId: 'synthetic-lifecycle', actorId: 'synthetic-operator' };
const entity = { type: 'product', id: 'synthetic-product', label: 'Synthetic product' };
const intake = { type: 'company', id: '__intake__', label: 'Intake' };
const documentId = 'doc_22222222-2222-4222-8222-222222222222';
const sourceId = 'library:' + documentId;
const requirements = [
  {
    field: 'product.material',
    label: 'Material',
    priority: 100,
    question: 'What is the material?',
    why: 'A material requires evidence.',
    requested_materials: ['Specification'],
  },
];
const extract = async ({ segments }) => ({
  facts: [
    {
      field: 'product.material',
      value: segments[0].text,
      confidence: 0.9,
      evidence: [{ segment_id: segments[0].id, quote: segments[0].text }],
    },
  ],
  questions: [],
});
const asset = (overrides = {}) => ({
  enterprise_id: principal.enterpriseId,
  entity,
  source_id: sourceId,
  revision: '1',
  filename: 'synthetic.txt',
  media_type: 'text/plain',
  bytes: Buffer.from('Cotton 1'),
  ...overrides,
});

function latch() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'buyersite-lifecycle-'));
  const databasePath = join(directory, 'knowledge.sqlite');
  const opened = new Set();
  const current = { version: 1, document_revision: 1, review_state: 'verified', present: true };
  const documents = () =>
    current.present
      ? [
          {
            enterprise_id: principal.enterpriseId,
            document_id: documentId,
            source_id: sourceId,
            revision: String(current.version),
            document_revision: current.document_revision,
            review_state: current.review_state,
          },
        ]
      : [];
  const library = {
    listDocuments: async () => documents(),
    readDocument: async ({ version = current.version, entity: target = entity }) =>
      asset({
        entity: target,
        revision: String(version),
        bytes: Buffer.from('Cotton ' + version),
        is_current_version: Number(version) === current.version,
        document_revision: current.document_revision,
        review_state: current.review_state,
      }),
  };
  const open = (options = {}) => {
    const agent = createInformationAgent({
      databasePath,
      principal,
      library,
      provider: { extract },
      requirements,
      ...options,
    });
    opened.add(agent);
    return agent;
  };
  const close = (agent) => {
    agent.close();
    opened.delete(agent);
  };
  t.after(() => {
    for (const agent of opened) agent.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return { databasePath, open, close, current, documents, library };
}

async function importConfirmed(agent) {
  const result = await agent.ingestLibraryDocument({ documentId, version: 1, entity });
  agent.reviewFact({ entity, fact_id: result.facts[0].id, action: 'confirm' });
  return result;
}

test('operator retirement survives restart and future library rereads while retaining audit and evidence', async (t) => {
  const f = fixture(t);
  let agent = f.open();
  const initial = await importConfirmed(agent);
  assert.equal(agent.getKnowledge({ entity }).ready, true);
  agent.retireSource({ source_id: sourceId, reason: 'The owner withdrew this brochure.' });
  f.close(agent);
  agent = f.open();
  const history = agent.getKnowledge({ entity });
  assert.equal(history.facts[0].stale, true);
  assert.deepEqual(history.learning.confirmed_facts, []);
  assert.equal(history.ready, false);
  const inspection = agent.inspectSource({
    entity,
    source_id: sourceId,
    revision: '1',
    includeSegments: true,
  });
  assert.equal(inspection.parsed.segments[0].text, 'Cotton 1');
  assert.equal(inspection.source.sha256, initial.source.sha256);
  assert.equal(Object.hasOwn(inspection.source, 'bytes'), false);
  assert.ok(agent.audit().some((event) => event.action === 'source.retired'));
  const reread = await agent.ingestLibraryDocument({ documentId, entity }, { analyze: false });
  assert.equal(reread.source.lifecycle, 'retired');
  f.current.version = 2;
  f.current.document_revision = 2;
  agent.reconcileLibrarySources({ documents: f.documents() });
  const newer = await agent.ingestLibraryDocument({ documentId, entity }, { analyze: false });
  assert.equal(newer.source.lifecycle, 'retired');
  assert.equal(
    agent.getKnowledge({ entity }).sources.some((row) => row.active),
    false,
  );
});

test('suspension affects library evidence only and restoration requires a successful authorized reread', async (t) => {
  const f = fixture(t);
  const agent = f.open();
  agent.reconcileLibrarySources({ documents: f.documents() });
  await importConfirmed(agent);
  await agent.ingestAsset(asset({ source_id: 'upload:independent', source_kind: 'upload' }), {
    analyze: false,
  });
  const generation = agent.getSourceProgress({ entity })[0].generation;
  agent.suspendLibrarySources({ reason: 'Authorization expired.' });
  assert.equal(agent.getKnowledge({ entity }).learning.confirmed_facts.length, 0);
  await agent.ingestAsset(asset(), { analyze: false });
  agent.reconcileLibrarySources({ documents: f.documents() });
  const before = agent.getSourceProgress({ entity });
  assert.equal(before.find((row) => row.source_id === sourceId).active, false);
  assert.equal(before.find((row) => row.source_id === 'upload:independent').active, true);
  const restored = await agent.ingestLibraryDocument({ documentId, entity }, { analyze: false });
  assert.equal(restored.source.active, true);
  assert.ok(restored.source.generation > generation);
  assert.ok(restored.source.last_verified_at);
  assert.equal(agent.getKnowledge({ entity }).learning.confirmed_facts.length, 1);
});

test('a complete empty snapshot durably withdraws sources and a later listing alone cannot restore them', async (t) => {
  const f = fixture(t);
  let agent = f.open();
  agent.reconcileLibrarySources({ documents: f.documents() });
  await importConfirmed(agent);
  assert.equal(agent.reconcileLibrarySources({ documents: [] }).invalidated.length, 1);
  f.close(agent);
  agent = f.open();
  agent.reconcileLibrarySources({ documents: f.documents() });
  const state = agent.getKnowledge({ entity });
  assert.equal(state.sources[0].lifecycle, 'withdrawn');
  assert.equal(state.facts[0].stale, true);
  assert.equal(state.summary.pending_sources, 1);
  assert.ok(state.questions.some((question) => question.reason === 'source_unavailable'));
  await agent.ingestLibraryDocument({ documentId, entity }, { analyze: false });
  assert.equal(agent.getKnowledge({ entity }).ready, true);
});

test('metadata review changes invalidate knowledge and stale or foreign snapshots are rejected atomically', async (t) => {
  const f = fixture(t);
  const agent = f.open();
  agent.reconcileLibrarySources({ documents: f.documents() });
  await importConfirmed(agent);
  f.current.document_revision = 2;
  f.current.review_state = 'rejected';
  agent.reconcileLibrarySources({ documents: f.documents() });
  assert.equal(agent.getSourceProgress({ entity })[0].lifecycle, 'rejected');
  assert.equal(agent.getKnowledge({ entity }).learning.confirmed_facts.length, 0);
  f.current.document_revision = 3;
  f.current.review_state = 'verified';
  agent.reconcileLibrarySources({ documents: f.documents() });
  assert.equal(agent.getSourceProgress({ entity })[0].lifecycle, 'pending_refresh');
  await agent.ingestLibraryDocument({ documentId, entity }, { analyze: false });
  const before = agent.getSourceProgress({ entity });
  assert.throws(
    () =>
      agent.reconcileLibrarySources({ documents: [{ ...f.documents()[0], document_revision: 1 }] }),
    { code: 'LIBRARY_SOURCE_CHANGED' },
  );
  assert.throws(
    () =>
      agent.reconcileLibrarySources({
        documents: [{ ...f.documents()[0], enterprise_id: 'other-enterprise' }],
      }),
    { code: 'TENANT_MISMATCH' },
  );
  assert.deepEqual(agent.getSourceProgress({ entity }), before);
  assert.equal(agent.getKnowledge({ entity }).ready, true);
});

test('parse-only discovery persists evidence without semantic inference and assignment reuses the immutable source', async (t) => {
  const f = fixture(t);
  let calls = 0;
  const agent = f.open({
    requirements: [],
    provider: {
      extract: async (input) => {
        calls++;
        return extract(input);
      },
    },
  });
  await agent.ingestAsset(
    asset({ source_id: 'upload:discovery', source_kind: 'upload', entity: intake }),
    { analyze: false },
  );
  const parsed = await agent.parseSourceOnly({
    entity: intake,
    source_id: 'upload:discovery',
    revision: '1',
  });
  assert.equal(calls, 0);
  assert.equal(parsed.parsed.segments[0].text, 'Cotton 1');
  const basic = agent.inspectSource({
    entity: intake,
    source_id: 'upload:discovery',
    revision: '1',
  });
  assert.equal(basic.parsed.segment_count, 1);
  assert.equal(Object.hasOwn(basic.parsed, 'segments'), false);
  assert.equal(Object.hasOwn(basic.source, 'bytes'), false);
  assert.equal(basic.analysis, null);
  agent.assignSource({ source_id: 'upload:discovery', revision: '1', entity });
  const target = agent.inspectSource({
    entity,
    source_id: 'upload:discovery',
    revision: '1',
    includeSegments: true,
  });
  assert.equal(target.parsed.id, parsed.parsed.id);
  await agent.analyzeSource({ entity, source_id: 'upload:discovery', revision: '1' });
  assert.equal(calls, 1);
  assert.equal(agent.audit().filter((event) => event.action === 'source.received').length, 1);
  assert.equal(agent.audit().filter((event) => event.action === 'source.parsed').length, 1);
  assert.deepEqual(
    agent
      .listEntities()
      .map((row) => row.id)
      .sort(),
    ['__intake__', entity.id],
  );
});

for (const change of ['retire', 'supersede', 'suspend-and-reread']) {
  test(`a late extractor cannot commit after another SQLite connection performs ${change}`, async (t) => {
    const f = fixture(t);
    const entered = latch();
    const release = latch();
    const agent = f.open({
      provider: {
        extract: async (input) => {
          entered.resolve();
          await release.promise;
          return extract(input);
        },
      },
    });
    const other = f.open();
    await agent.ingestLibraryDocument({ documentId, entity }, { analyze: false });
    const work = agent.analyzeSource({ entity, source_id: sourceId, revision: '1' });
    await entered.promise;
    if (change === 'retire')
      other.retireSource({ source_id: sourceId, reason: 'Revoked while inference was running.' });
    else if (change === 'supersede')
      await other.ingestAsset(asset({ revision: '2', bytes: Buffer.from('New material') }), {
        analyze: false,
      });
    else {
      other.suspendLibrarySources({ reason: 'Access needs reauthorization.' });
      await other.ingestLibraryDocument({ documentId, entity }, { analyze: false });
    }
    release.resolve();
    await assert.rejects(work, {
      code: change === 'suspend-and-reread' ? 'SOURCE_STATE_CHANGED' : 'STALE_SOURCE',
    });
    assert.deepEqual(other.getKnowledge({ entity }).facts, []);
    assert.equal(
      other.inspectSource({ entity, source_id: sourceId, revision: '1' }).analysis,
      null,
    );
  });
}

test('a pending first library read cannot undo a concurrent authorization suspension', async (t) => {
  const f = fixture(t);
  const entered = latch();
  const release = latch();
  const agent = f.open({
    library: {
      ...f.library,
      readDocument: async (input) => {
        entered.resolve();
        await release.promise;
        return f.library.readDocument(input);
      },
    },
  });
  const other = f.open();
  const work = agent.ingestLibraryDocument({ documentId, entity }, { analyze: false });
  await entered.promise;
  other.suspendLibrarySources({ reason: 'The shared library authorization was revoked.' });
  release.resolve();
  await assert.rejects(work, { code: 'SOURCE_STATE_CHANGED' });
  assert.deepEqual(other.getKnowledge({ entity }).sources, []);
});

test('worker lease loss fences late extraction and every public mutation without a failure write', async (t) => {
  const f = fixture(t);
  const entered = latch();
  const release = latch();
  let allowed = true;
  const agent = f.open({
    writeGuard: () => allowed,
    provider: {
      extract: async (input) => {
        entered.resolve();
        await release.promise;
        return extract(input);
      },
    },
  });
  await agent.ingestAsset(asset(), { analyze: false });
  const work = agent.analyzeSource({ entity, source_id: sourceId, revision: '1' });
  await entered.promise;
  const before = agent.audit();
  allowed = false;
  release.resolve();
  await assert.rejects(work, { code: 'WRITE_GUARD_REJECTED' });
  assert.deepEqual(agent.audit(), before);
  assert.equal(agent.inspectSource({ entity, source_id: sourceId, revision: '1' }).analysis, null);
  const question = agent.getNextQuestions({ entity }).questions[0];
  for (const mutate of [
    () => agent.retireSource({ source_id: sourceId, reason: 'Retire.' }),
    () => agent.assignSource({ source_id: sourceId, revision: '1', entity: intake }),
    () => agent.suspendLibrarySources({ reason: 'Suspend.' }),
    () => agent.reconcileLibrarySources({ documents: [] }),
    () => agent.deferQuestion({ entity, question_id: question.id, reason: 'Later.' }),
    () => agent.resumeField({ entity, field: 'product.material' }),
  ])
    assert.throws(mutate, { code: 'WRITE_GUARD_REJECTED' });
  assert.deepEqual(agent.audit(), before);
});

test('worker lease loss after awaited transcription prevents even the parsed evidence commit', async (t) => {
  const f = fixture(t);
  const entered = latch();
  const release = latch();
  let allowed = true;
  const agent = f.open({
    writeGuard: () => allowed,
    provider: {
      transcribe: async () => {
        entered.resolve();
        await release.promise;
        return { text: 'Cotton' };
      },
    },
  });
  await agent.ingestAsset(asset({ filename: 'synthetic.wav', media_type: 'audio/wav' }), {
    analyze: false,
  });
  const work = agent.parseSourceOnly({ entity, source_id: sourceId, revision: '1' });
  await entered.promise;
  allowed = false;
  release.resolve();
  await assert.rejects(work, { code: 'WRITE_GUARD_REJECTED' });
  assert.equal(agent.inspectSource({ entity, source_id: sourceId, revision: '1' }).parsed, null);
});

test('the final write guard rolls back a complete SQLite transaction when the lease is lost', (t) => {
  const f = fixture(t);
  let allowed = true;
  const store = openKnowledgeStore({
    path: f.databasePath,
    ...principal,
    writeGuard: () => allowed,
  });
  try {
    assert.throws(
      () =>
        store.transaction(() => {
          store.putSource(asset());
          allowed = false;
        }),
      { code: 'WRITE_GUARD_REJECTED' },
    );
    assert.deepEqual(store.listSources(entity), []);
    assert.deepEqual(store.audit(), []);
  } finally {
    store.close();
  }
});

test('questions beyond the first hundred remain answerable and deferrable', async (t) => {
  const f = fixture(t);
  const agent = f.open({
    requirements: [],
    provider: {
      extract: async ({ source, segments }) => {
        const start = source.source_id.endsWith('second') ? 100 : 0;
        const count = start ? 5 : 100;
        return {
          facts: Array.from({ length: count }, (_, i) => ({
            field: `product.extra_${start + i}`,
            value: 'Cotton',
            confidence: 0.9,
            evidence: [{ segment_id: segments[0].id, quote: 'Cotton' }],
          })),
          questions: [],
        };
      },
    },
  });
  await agent.ingestAsset(asset({ source_id: 'upload:first', source_kind: 'upload' }));
  await agent.ingestAsset(asset({ source_id: 'upload:second', source_kind: 'upload' }));
  const lastPage = agent.getNextQuestions({ entity, offset: 100, limit: 100 });
  assert.equal(lastPage.total_open, 105);
  assert.equal(lastPage.questions.length, 5);
  assert.equal(lastPage.has_more, false);
  agent.deferQuestion({
    entity,
    question_id: lastPage.questions[0].id,
    reason: 'The label is being checked.',
  });
  const result = agent.answerQuestion({
    entity,
    question_id: lastPage.questions[1].id,
    answer: 'Cotton',
    request_id: 'beyond-first-page',
  });
  assert.equal(result.fact.status, 'confirmed');
  assert.equal(agent.getNextQuestions({ entity }).total_open, 103);
});

test('source supplements beyond the first hundred can be linked without hiding unfinished sources', async (t) => {
  const f = fixture(t);
  const agent = f.open({ requirements: [] });
  for (let i = 0; i < 105; i++)
    await agent.ingestAsset(asset({ source_id: `upload:pending-${i}`, source_kind: 'upload' }), {
      analyze: false,
    });
  const question = agent.getNextQuestions({ entity, offset: 100 }).questions[0];
  await agent.ingestAsset(asset({ source_id: 'upload:transcript', source_kind: 'upload' }));
  const result = agent.linkSupplement({
    entity,
    question_id: question.id,
    replacement_source_id: 'upload:transcript',
    replacement_revision: '1',
    reason: 'An authenticated transcript of the source.',
  });
  assert.equal(result.supplement.source_id, question.source_id);
  assert.equal(result.summary.pending_sources, 104);
  assert.equal(result.ready, false);
});

test('withdrawn original values leave correction memory while an independent human correction remains available', async (t) => {
  const f = fixture(t);
  const agent = f.open();
  const original = await agent.ingestAsset(asset());
  agent.reviewFact({
    entity,
    fact_id: original.facts[0].id,
    action: 'correct',
    value: 'Linen',
    reason: 'The product label confirms linen.',
    request_id: 'correction',
  });
  assert.equal(agent.getKnowledge({ entity }).learning.correction_examples.length, 1);
  agent.retireSource({ source_id: sourceId, reason: 'Remove original source access.' });
  const learning = agent.getKnowledge({ entity }).learning;
  assert.deepEqual(learning.correction_examples, []);
  assert.equal(learning.confirmed_facts[0].value, 'Linen');
});

test('a cycle freshness failure persists invalidation instead of only suppressing its response', async (t) => {
  const f = fixture(t);
  let agent = f.open({
    provider: {
      extract: async (input) => {
        f.current.version = 2;
        f.current.document_revision = 2;
        return extract(input);
      },
    },
  });
  const result = await runLibraryCycle(agent, { mode: 'run', bindings: [{ documentId, entity }] });
  assert.equal(result.ready, false);
  f.close(agent);
  agent = f.open();
  const knowledge = agent.getKnowledge({ entity });
  assert.equal(knowledge.sources[0].active, false);
  assert.equal(knowledge.facts[0].stale, true);
  assert.deepEqual(knowledge.learning.confirmed_facts, []);
});
