import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createInformationAgent } from './index.mjs';
import { runLibraryCycle } from './cycle.mjs';

const entity = { type: 'product', id: 'synthetic-a', label: 'Synthetic A' };
const principal = { enterpriseId: 'synthetic-enterprise', actorId: 'operator' };
const ids = ['doc_00000000-0000-0000-0000-000000000001', 'doc_00000000-0000-0000-0000-000000000002'];
const bindings = ids.map((documentId) => ({ documentId, entity }));

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'knowledge-cycle-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const documents = new Map(ids.map((id) => [id, 1]));
  let reads = 0;
  let extractions = 0;
  let failRead = false;
  let changeDuringExtraction = false;
  const library = {
    listDocuments: async () => [...documents].map(([id, version]) => ({
      document_id: id, source_id: 'library:' + id, revision: String(version),
      document_revision: version, enterprise_id: principal.enterpriseId,
    })),
    readDocument: async ({ documentId, version, entity: target }) => {
      reads++;
      if (failRead && documentId === ids[1]) {
        throw Object.assign(new Error('private detail'), { code: 'LIBRARY_AUTH_REQUIRED' });
      }
      return {
        enterprise_id: principal.enterpriseId, entity: target,
        source_id: 'library:' + documentId, revision: String(version),
        filename: 'synthetic.txt', media_type: 'text/plain',
        bytes: Buffer.from('Model A, revision ' + version),
        is_current_version: documents.get(documentId) === version,
      };
    },
  };
  const provider = { extract: async (input) => {
    extractions++;
    if (changeDuringExtraction) documents.set(ids[0], 2);
    return { facts: [{
      field: 'product.model', value: 'A', confidence: 0.9,
      evidence: [{ segment_id: input.segments[0].id, quote: 'Model A' }],
    }], questions: [] };
  }};
  const open = () => createInformationAgent({
    databasePath: join(directory, 'knowledge.sqlite'), principal, library, provider,
  });
  return { open, documents, counts: () => ({ reads, extractions }),
    failRead: () => { failRead = true; }, change: () => { changeDuringExtraction = true; } };
}

test('standalone plan does not ingest; run reuses successful durable analyses after restart', async (t) => {
  const f = fixture(t);
  let agent = f.open();
  try {
    const plan = await runLibraryCycle(agent, { bindings });
    assert.equal(plan.mode, 'plan');
    assert.deepEqual(f.counts(), { reads: 0, extractions: 0 });
    const first = await runLibraryCycle(agent, { mode: 'run', bindings });
    assert.equal(first.entities[0].status, 'waiting_for_review');
    assert.ok(first.entities[0].questions.length);
    assert.equal(f.counts().extractions, 2);
  } finally { agent.close(); }
  agent = f.open();
  try {
    const repeated = await runLibraryCycle(agent, { mode: 'run', bindings });
    assert.ok(repeated.rows.every((row) => row.status === 'already_analyzed'));
    assert.equal(f.counts().extractions, 2);
    f.documents.set(ids[0], 2);
    const updated = await runLibraryCycle(agent, { mode: 'run', bindings });
    assert.equal(updated.rows[0].status, 'analyzed');
    assert.equal(updated.rows[1].status, 'already_analyzed');
    assert.equal(f.counts().extractions, 3);
    assert.equal(agent.getSourceProgress({ entity }).find((row) =>
      row.source_id === 'library:' + ids[0] && row.revision === '1').active, false);
  } finally { agent.close(); }
});

test('authorization failure prevents semantic inference and suppresses current questions', async (t) => {
  const f = fixture(t);
  const agent = f.open();
  try {
    f.failRead();
    const result = await runLibraryCycle(agent, { mode: 'run', bindings });
    assert.equal(result.ready, false);
    assert.equal(result.entities[0].status, 'blocked');
    assert.equal(f.counts().extractions, 0);
    assert.deepEqual(result.entities[0].questions, []);
    assert.ok(!JSON.stringify(result).includes('private detail'));
  } finally { agent.close(); }
});

test('changed remote version during extraction blocks the final readiness result', async (t) => {
  const f = fixture(t);
  const agent = f.open();
  try {
    f.change();
    const result = await runLibraryCycle(agent, { mode: 'run', bindings });
    assert.equal(result.ready, false);
    assert.equal(result.entities[0].freshness, 'changed_or_unavailable');
    assert.equal(result.entities[0].knowledge_available, false);
  } finally { agent.close(); }
});

test('a manifest omitting an active linked library source cannot certify current knowledge', async (t) => {
  const f = fixture(t);
  const agent = f.open();
  try {
    await runLibraryCycle(agent, { mode: 'run', bindings });
    const result = await runLibraryCycle(agent, { mode: 'run', bindings: bindings.slice(0, 1) });
    assert.equal(result.entities[0].status, 'blocked');
    assert.equal(result.entities[0].unmanaged_sources.length, 1);
    assert.equal(result.unassigned_document_count, 1);
  } finally { agent.close(); }
});

test('duplicate bindings are rejected before library access', async (t) => {
  const f = fixture(t);
  const agent = f.open();
  try {
    await assert.rejects(runLibraryCycle(agent, { bindings: [bindings[0], bindings[0]] }),
      { code: 'DUPLICATE_CYCLE_BINDING' });
    assert.deepEqual(f.counts(), { reads: 0, extractions: 0 });
  } finally { agent.close(); }
});
