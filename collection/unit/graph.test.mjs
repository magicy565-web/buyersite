import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { createInformationAgent } from '../agent/index.mjs';
import { entityKey, KnowledgeError } from '../agent/contracts.mjs';
import { GRAPH_LIMITS, openKnowledgeGraph } from './graph.mjs';

const product = { type: 'product', id: 'A1', label: 'A1 灯具' };
const secondProduct = { type: 'product', id: 'B2', label: 'B2 灯具' };
const company = { type: 'company', id: 'Factory', label: 'Example Factory' };
const provider = {
  async extract({ segments }) {
    return {
      facts: segments.flatMap((segment) =>
        segment.text.split('\n').flatMap((line) => {
          const match = /^((?:company|product)\.[a-z_]+)=(.+)$/.exec(line);
          return match
            ? [
                {
                  field: match[1],
                  value: match[2],
                  confidence: 0.9,
                  evidence: [{ segment_id: segment.id, quote: line }],
                },
              ]
            : [];
        }),
      ),
      questions: [],
    };
  },
};

function fixture(t, options = {}) {
  const directory = options.directory ?? mkdtempSync(join(tmpdir(), 'knowledge-graph-'));
  const databasePath = join(directory, 'unit.sqlite');
  const enterpriseId = options.enterpriseId ?? 'graph-tenant';
  const actorId = options.actorId ?? 'trusted-reviewer';
  const registry = new Map(
    [company, product, secondProduct].map((item) => [entityKey(item), item]),
  );
  const core = createInformationAgent({
    databasePath,
    principal: { enterpriseId, actorId },
    provider,
  });
  let freshness = 'ready';
  let modifyKnowledge = (value) => value;
  const getKnowledge = (entity) =>
    modifyKnowledge({ ...core.getKnowledge({ entity }), freshness: { status: freshness } });
  const graphOptions = {
    databasePath,
    enterpriseId,
    actorId,
    resolveEntity(input) {
      const found = registry.get(typeof input === 'string' ? input : entityKey(input));
      if (!found) throw new KnowledgeError('ENTITY_NOT_FOUND', 'Unknown registered entity');
      return found;
    },
    getKnowledge,
    listEntities: () => [...registry.values()],
    ...options.graphOptions,
  };
  let graph = openKnowledgeGraph(graphOptions);
  t.after(() => {
    graph.close();
    core.close();
    if (!options.directory) rmSync(directory, { recursive: true, force: true });
  });
  return {
    directory,
    core,
    registry,
    graphOptions,
    get graph() {
      return graph;
    },
    setFreshness(value) {
      freshness = value;
    },
    modifyKnowledge(fn) {
      modifyKnowledge = fn;
    },
    reopen() {
      graph.close();
      graph = openKnowledgeGraph(graphOptions);
      return graph;
    },
    async ingest(field, value, extra = {}) {
      const target = field.startsWith('company.') ? company : product;
      const asset = {
        source_id: `upload:${randomUUID()}`,
        revision: '1',
        source_kind: 'upload',
        enterprise_id: enterpriseId,
        entity: target,
        filename: 'synthetic.txt',
        media_type: 'text/plain',
        bytes: Buffer.from(`${field}=${value}`),
        ...extra,
      };
      const result = await core.ingestAsset(asset);
      assert.equal(result.facts.length, 1);
      const fact = result.facts[0];
      if (extra.confirm !== false)
        core.reviewFact({ entity: asset.entity, fact_id: fact.id, action: 'confirm' });
      return { fact, asset };
    },
  };
}
const materialProposal = (fact, extra = {}) => ({
  subject: product,
  predicate: 'describes_material',
  object: { type: 'material', label: fact.value },
  evidence: [{ entity: product, fact_id: fact.id }],
  reason: '保留原文和适用条件，等待审核。',
  ...extra,
});

test('confirmed field projections preserve full statements and actual source evidence', async (t) => {
  const f = fixture(t);
  const value = '铝合金，仅外壳；紧固件为不锈钢，不适用于旧版本。';
  const { fact } = await f.ingest('product.material', value);
  await f.ingest('product.application', '仅室内，不适用于潮湿环境。', { confirm: false });
  await f.ingest('company.manufactured_products', 'A1 — 仅标准版本。');
  const result = f.graph.read({ entity: product });
  assert.equal(result.edges.length, 1);
  assert.equal(result.edges[0].origin, 'derived');
  assert.equal(result.edges[0].projection, 'whole_field_statement');
  assert.equal(result.edges[0].object.label, value);
  assert.deepEqual(result.edges[0].statements, [value]);
  assert.equal(result.edges[0].evidence[0].fact_id, fact.id);
  assert.equal(result.edges[0].evidence[0].source_evidence[0].quote, `product.material=${value}`);
  assert.equal(result.edges[0].usable, true);
  assert.equal(
    f.graph.read({ entity: company }).edges.length,
    0,
    'No automatic company/product ownership claims',
  );
  assert.equal(f.graph.read({ entity: product }).version, result.version);
});

test('model and human proposals need core evidence and remain candidates until audited review', async (t) => {
  const f = fixture(t);
  const { fact } = await f.ingest('product.material', '铝合金', { confirm: false });
  const proposal = f.graph.propose(
    materialProposal(fact, {
      origin: 'model',
      request_id: 'proposal-1',
      status: 'confirmed',
      reviewed_by: 'injected',
    }),
  );
  assert.equal(proposal.status, 'candidate');
  assert.equal(proposal.created_by, 'trusted-reviewer');
  assert.equal(proposal.reviewed_by, undefined);
  assert.deepEqual(proposal.blocked_reasons, ['EVIDENCE_UNCONFIRMED']);
  assert.equal(f.graph.read({ entity: product }).edges.length, 0);
  assert.equal(f.graph.read({ entity: product, includeCandidates: true }).edges.length, 1);
  assert.throws(() => f.graph.review({ id: proposal.id, action: 'confirm', reason: '审核' }), {
    code: 'GRAPH_EVIDENCE_UNAVAILABLE',
  });
  f.core.reviewFact({ entity: product, fact_id: fact.id, action: 'confirm' });
  const reviewed = f.graph.review({
    id: proposal.id,
    action: 'confirm',
    reason: '已逐条核对来源。',
    request_id: 'review-1',
    actor_id: 'injected',
  });
  assert.equal(reviewed.status, 'confirmed');
  assert.equal(reviewed.reviewed_by, 'trusted-reviewer');
  assert.equal(reviewed.revision, 2);
  assert.equal(reviewed.usable, true);
  assert.equal(f.graph.audit().events.length, 2);
  assert.equal(
    f.graph.review({
      id: proposal.id,
      action: 'confirm',
      reason: '已逐条核对来源。',
      request_id: 'review-1',
    }).id,
    reviewed.id,
  );
  assert.equal(f.graph.audit().events.length, 2);
  assert.throws(
    () =>
      f.graph.review({
        id: proposal.id,
        action: 'reject',
        reason: 'Changed',
        request_id: 'review-1',
      }),
    { code: 'REQUEST_ID_CONFLICT' },
  );
  assert.equal(
    f
      .reopen()
      .read({ entity: product })
      .edges.find((edge) => edge.origin === 'model').reviewed_by,
    'trusted-reviewer',
  );
});

test('retired sources disappear from consumer and candidate views while history survives restart', async (t) => {
  const f = fixture(t);
  const { fact, asset } = await f.ingest('product.material', '铝合金');
  const proposal = f.graph.propose(materialProposal(fact));
  f.graph.review({ id: proposal.id, action: 'confirm', reason: '核对通过。' });
  const before = f.graph.read({ entity: product });
  assert.equal(before.edges.length, 2);
  f.core.retireSource({ source_id: asset.source_id, revision: '1', reason: '供应商撤回。' });
  assert.equal(f.graph.read({ entity: product }).edges.length, 0);
  assert.equal(f.graph.read({ entity: product, includeCandidates: true }).edges.length, 0);
  const history = f.reopen().read({ entity: product, includeHistory: true });
  assert.equal(history.edges.length, 2);
  assert.ok(
    history.edges.every(
      (edge) => !edge.usable && edge.stale && edge.blocked_reasons.includes('EVIDENCE_STALE'),
    ),
  );
  assert.ok(history.edges.every((edge) => edge.evidence[0].source_evidence.length === 0));
  assert.ok(
    history.edges.every(
      (edge) => edge.evidence_snapshot[0].source_evidence[0].quote === 'product.material=铝合金',
    ),
  );
  assert.notEqual(f.graph.read({ entity: product }).version, before.version);
});

test('new conflicting evidence suppresses derived and reviewed relationships until the core conflict is resolved', async (t) => {
  const f = fixture(t);
  const first = await f.ingest('product.material', '铝合金');
  const proposal = f.graph.propose(materialProposal(first.fact));
  f.graph.review({ id: proposal.id, action: 'confirm', reason: '核对通过。' });
  await f.ingest('product.material', '钢', { confirm: false });
  assert.equal(f.graph.read({ entity: product }).edges.length, 0);
  assert.equal(f.graph.read({ entity: product, includeCandidates: true }).edges.length, 0);
  assert.ok(
    f.graph
      .read({ entity: product, includeHistory: true })
      .edges.every((edge) => edge.blocked_reasons.includes('EVIDENCE_CONFLICT')),
  );
  f.core.reviewFact({
    entity: product,
    fact_id: first.fact.id,
    action: 'confirm',
    replace: true,
    reason: '新版仅采用铝合金。',
  });
  assert.equal(f.graph.read({ entity: product }).edges.length, 2);
});

test('library freshness is a live dependency even when core source bytes remain active', async (t) => {
  const f = fixture(t);
  const { fact } = await f.ingest('product.material', '铝合金', {
    source_id: 'library:synthetic-library-source',
    source_kind: 'library',
  });
  const proposal = f.graph.propose(materialProposal(fact));
  f.graph.review({ id: proposal.id, action: 'confirm', reason: '核对通过。' });
  f.setFreshness('expired');
  assert.equal(f.graph.read({ entity: product }).edges.length, 0);
  assert.equal(f.graph.read({ entity: product, includeCandidates: true }).edges.length, 0);
  assert.ok(
    f.graph
      .read({ entity: product, includeHistory: true })
      .edges.every((edge) => edge.blocked_reasons.includes('EVIDENCE_NOT_FRESH')),
  );
  assert.throws(() => f.graph.propose(materialProposal(fact)), {
    code: 'GRAPH_EVIDENCE_UNAVAILABLE',
  });
  f.setFreshness('ready');
  assert.equal(f.graph.read({ entity: product }).edges.length, 2);
});

test('source replacement leaves reviewed old relationships historical and derives only the current version', async (t) => {
  const f = fixture(t);
  const first = await f.ingest('product.material', '旧材质');
  const proposal = f.graph.propose(materialProposal(first.fact));
  f.graph.review({ id: proposal.id, action: 'confirm', reason: '原版本审核。' });
  await f.ingest('product.material', '新材质', { source_id: first.asset.source_id, revision: '2' });
  const current = f.graph.read({ entity: product });
  assert.equal(current.edges.length, 1);
  assert.equal(current.edges[0].object.label, '新材质');
  assert.equal(current.edges[0].source_versions[0].revision, '2');
  const old = f.graph
    .read({ entity: product, includeHistory: true })
    .edges.find((edge) => edge.id === proposal.id);
  assert.equal(old.status, 'confirmed');
  assert.equal(old.usable, false);
  assert.throws(
    () => f.graph.review({ id: proposal.id, action: 'confirm', reason: '不能重用旧版。' }),
    { code: 'GRAPH_EVIDENCE_UNAVAILABLE' },
  );
});

test('tenant and entity isolation apply to proposals, reads, human review, receipts and audit', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'graph-isolation-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const a = fixture(t, { directory, enterpriseId: 'tenant-a', actorId: 'reviewer-a' });
  const b = fixture(t, { directory, enterpriseId: 'tenant-b', actorId: 'reviewer-b' });
  const first = await a.ingest('product.material', 'Tenant A material');
  const edgeA = a.graph.propose(materialProposal(first.fact, { request_id: 'same-id' }));
  assert.equal(b.graph.read().edges.length, 0);
  assert.equal(b.graph.audit().events.length, 0);
  assert.throws(() => b.graph.review({ id: edgeA.id, action: 'confirm', reason: 'Unauthorized' }), {
    code: 'GRAPH_RELATION_NOT_FOUND',
  });
  assert.throws(() => b.graph.propose(materialProposal(first.fact)), {
    code: 'GRAPH_EVIDENCE_NOT_FOUND',
  });
  const second = await b.ingest('product.material', 'Tenant B material');
  const edgeB = b.graph.propose(materialProposal(second.fact, { request_id: 'same-id' }));
  assert.notEqual(edgeA.id, edgeB.id);
  assert.equal(b.graph.read({ includeCandidates: true }).edges.length, 2);
  assert.ok(b.graph.audit().events.every((event) => event.actor_id === 'reviewer-b'));
  assert.throws(
    () =>
      a.graph.propose(
        materialProposal(first.fact, {
          evidence: [{ entity: secondProduct, fact_id: first.fact.id }],
        }),
      ),
    { code: 'GRAPH_EVIDENCE_NOT_FOUND' },
  );
  assert.equal(a.graph.read({ entity: secondProduct }).edges.length, 0);
});

test('descriptor proposals cannot drop conditions, invent certification validity or cite unrelated facts', async (t) => {
  const f = fixture(t);
  const { fact } = await f.ingest('product.material', '铝合金，仅标准版外壳。');
  assert.throws(
    () =>
      f.graph.propose(materialProposal(fact, { object: { type: 'material', label: '铝合金' } })),
    { code: 'GRAPH_UNSUPPORTED_RELATION' },
  );
  assert.throws(
    () =>
      f.graph.propose(
        materialProposal(fact, {
          predicate: 'reports_certification',
          object: { type: 'certification', label: fact.value },
        }),
      ),
    { code: 'GRAPH_UNSUPPORTED_RELATION' },
  );
  assert.throws(
    () => f.graph.propose(materialProposal(fact, { predicate: 'has_valid_certification' })),
    { code: 'INVALID_GRAPH_PREDICATE' },
  );
  assert.throws(() => f.graph.propose(materialProposal(fact, { evidence: [] })), {
    code: 'GRAPH_EVIDENCE_REQUIRED',
  });
  const certificate = await f.ingest(
    'product.certification',
    '报告仅覆盖 A1 标准版；有效期及认证状态待确认。',
  );
  const edge = f.graph
    .read({ entity: product })
    .edges.find((item) => item.predicate === 'reports_certification');
  assert.equal(edge.object.label, certificate.fact.value);
  assert.equal(edge.object.kind, 'statement');
});

test('company/product relationships require explicit scoped relationship evidence and a human decision', async (t) => {
  const f = fixture(t);
  const wrong = await f.ingest('product.material', 'Example Factory 提供的铝合金。');
  const input = {
    subject: company,
    predicate: 'manufactures',
    object: product,
    reason: '核对制造关系。',
  };
  assert.throws(
    () => f.graph.propose({ ...input, evidence: [{ entity: product, fact_id: wrong.fact.id }] }),
    { code: 'GRAPH_UNSUPPORTED_RELATION' },
  );
  const actual = await f.ingest(
    'company.manufactured_products',
    'A1 — 只制造标准版外壳，其他零部件外购。',
  );
  const edge = f.graph.propose({
    ...input,
    origin: 'model',
    evidence: [{ entity: company, fact_id: actual.fact.id }],
  });
  assert.equal(f.graph.read({ entity: company }).edges.length, 0);
  const confirmed = f.graph.review({
    id: edge.id,
    action: 'confirm',
    reason: '仅按声明中的标准版外壳范围确认。',
  });
  assert.deepEqual(confirmed.statements, [actual.fact.value]);
  assert.equal(confirmed.projection, null);
  assert.ok(f.graph.read({ entity: product }).edges.some((item) => item.id === edge.id));
  assert.equal(f.graph.read({ entity: secondProduct }).edges.length, 0);
  const wrongId = await f.ingest('product.manufacturer', 'Factories only', {
    entity: secondProduct,
  });
  assert.throws(
    () =>
      f.graph.propose({
        ...input,
        object: secondProduct,
        evidence: [{ entity: secondProduct, fact_id: wrongId.fact.id }],
      }),
    { code: 'GRAPH_UNSUPPORTED_RELATION' },
  );
});

test('manual relationships use current entity labels while history preserves original endpoints and retries', async (t) => {
  const f = fixture(t);
  const { fact } = await f.ingest('company.manufactured_products', 'A1 — 仅制造标准版外壳。');
  const input = {
    subject: company,
    predicate: 'manufactures',
    object: product,
    evidence: [{ entity: company, fact_id: fact.id }],
    reason: '仅按来源声明的范围建立关系。',
    request_id: 'before-rename',
  };
  const proposal = f.graph.propose(input);
  f.graph.review({ id: proposal.id, action: 'confirm', reason: '已核对标准版外壳的制造范围。' });
  const before = f.graph.read({ entity: product });
  f.registry.set(entityKey(company), { ...company, label: '新企业名称' });
  f.registry.set(entityKey(product), { ...product, label: '新产品名称' });
  const after = f.graph.read({ entity: product });
  assert.equal(after.edges.length, 1);
  const edge = after.edges[0];
  assert.equal(edge.subject.label, '新企业名称');
  assert.equal(edge.object.label, '新产品名称');
  assert.equal(edge.evidence[0].entity.label, '新企业名称');
  assert.deepEqual(edge.statements, [fact.value]);
  assert.equal(after.nodes.find((node) => node.key === entityKey(product)).label, '新产品名称');
  assert.notEqual(after.version, before.version);
  assert.notEqual(edge.version, before.edges[0].version);
  assert.equal(f.graph.read({ entity: product }).version, after.version);
  assert.equal(edge.endpoint_snapshot, undefined);
  assert.equal(edge.evidence_snapshot, undefined);
  const historical = f.reopen().read({ entity: product, includeHistory: true }).edges[0];
  assert.equal(historical.subject.label, '新企业名称');
  assert.equal(historical.object.label, '新产品名称');
  assert.equal(historical.endpoint_snapshot.subject.label, company.label);
  assert.equal(historical.endpoint_snapshot.object.label, product.label);
  assert.equal(historical.evidence_snapshot[0].entity.label, company.label);
  const replay = f.graph.propose(input);
  assert.equal(replay.id, proposal.id);
  assert.equal(replay.subject.label, '新企业名称');
  assert.equal(replay.status, 'confirmed');
  assert.equal(f.graph.audit().events.length, 2, 'A rename must not break proposal idempotency');
  f.registry.delete(entityKey(company));
  assert.equal(f.graph.read({ entity: product }).edges.length, 0);
  assert.ok(
    f.graph
      .read({ entity: product, includeHistory: true })
      .edges[0].blocked_reasons.includes('ENTITY_UNAVAILABLE'),
  );
});

test('consumer versions track live source generations and reject contradictory source validity metadata', async (t) => {
  const f = fixture(t);
  const { fact } = await f.ingest('product.material', '铝合金');
  const proposal = f.graph.propose(materialProposal(fact));
  f.graph.review({ id: proposal.id, action: 'confirm', reason: '来源和范围已核实。' });
  const before = f.graph.read({ entity: product });
  f.modifyKnowledge((value) => ({
    ...value,
    sources: value.sources.map((source) => ({ ...source, generation: source.generation + 1 })),
  }));
  const refreshed = f.graph.read({ entity: product });
  assert.equal(refreshed.edges.length, 2);
  assert.notEqual(refreshed.version, before.version);
  assert.ok(
    refreshed.edges.every(
      (edge) => edge.version !== before.edges.find((old) => old.id === edge.id).version,
    ),
  );
  assert.equal(f.graph.read({ entity: product }).version, refreshed.version);
  for (const invalidMetadata of [
    { review_state: 'rejected' },
    { is_current_version: false },
    { sha256: '0'.repeat(64) },
    { enterprise_id: 'different-tenant' },
  ]) {
    f.modifyKnowledge((value) => ({
      ...value,
      sources: value.sources.map((source) => ({ ...source, ...invalidMetadata })),
    }));
    assert.equal(f.graph.read({ entity: product }).edges.length, 0);
    assert.ok(
      f.graph
        .read({ entity: product, includeHistory: true })
        .edges.every((edge) => edge.blocked_reasons.includes('EVIDENCE_STALE')),
    );
    assert.throws(
      () => f.graph.review({ id: proposal.id, action: 'confirm', reason: '不能确认失效证据。' }),
      { code: 'GRAPH_EVIDENCE_UNAVAILABLE' },
    );
  }
  f.modifyKnowledge((value) => value);
  assert.equal(f.graph.read({ entity: product }).version, before.version);
});

test('withdrawal and rejection preserve history and cannot be silently reconfirmed', async (t) => {
  const f = fixture(t);
  const { fact } = await f.ingest('product.material', '铝合金');
  const first = f.graph.propose(materialProposal(fact));
  f.graph.review({ id: first.id, action: 'confirm', reason: '通过。' });
  f.graph.review({ id: first.id, action: 'withdraw', reason: '撤回关系解释。' });
  const second = f.graph.propose(materialProposal(fact));
  f.graph.review({ id: second.id, action: 'reject', reason: '重复的关系提议。' });
  const history = f.graph.read({ entity: product, includeHistory: true }).edges;
  assert.equal(history.find((row) => row.id === first.id).status, 'withdrawn');
  assert.equal(history.find((row) => row.id === second.id).status, 'rejected');
  assert.equal(f.graph.read({ entity: product, includeCandidates: true }).edges.length, 1);
  for (const id of [first.id, second.id])
    assert.throws(() => f.graph.review({ id, action: 'confirm', reason: '恢复。' }), {
      code: 'GRAPH_REVIEW_CONFLICT',
    });
});

test('guard rejection rolls back relationship, receipt and audit in the same SQLite transaction', async (t) => {
  let enabled = false;
  let calls = 0;
  const f = fixture(t, {
    graphOptions: {
      writeGuard() {
        return !enabled || ++calls < 3;
      },
    },
  });
  const { fact } = await f.ingest('product.material', '铝合金');
  enabled = true;
  assert.throws(() => f.graph.propose(materialProposal(fact, { request_id: 'retry-safe' })), {
    code: 'WRITE_GUARD_REJECTED',
  });
  enabled = false;
  assert.equal(f.graph.audit().events.length, 0);
  assert.equal(f.graph.read({ entity: product, includeHistory: true }).edges.length, 1);
  assert.equal(
    f.graph.propose(materialProposal(fact, { request_id: 'retry-safe' })).status,
    'candidate',
  );
  assert.equal(f.graph.audit().events.length, 1);
});

test('a changing callback state before commit rolls back review even without an await', async (t) => {
  let mode = false;
  let calls = 0;
  let invalidate = false;
  const f = fixture(t, {
    graphOptions: {
      writeGuard() {
        if (mode && ++calls === 3) invalidate = true;
      },
    },
  });
  const { fact } = await f.ingest('product.material', '铝合金');
  const proposal = f.graph.propose(materialProposal(fact));
  f.modifyKnowledge((value) =>
    invalidate
      ? {
          ...value,
          sources: value.sources.map((source) => ({
            ...source,
            active: false,
            lifecycle: 'retired',
            generation: source.generation + 1,
          })),
        }
      : value,
  );
  mode = true;
  assert.throws(
    () =>
      f.graph.review({
        id: proposal.id,
        action: 'confirm',
        reason: '核对。',
        request_id: 'review-retry',
      }),
    { code: 'GRAPH_EVIDENCE_UNAVAILABLE' },
  );
  mode = false;
  invalidate = false;
  assert.equal(f.graph.audit().events.length, 1);
  assert.equal(
    f.graph
      .read({ entity: product, includeCandidates: true })
      .edges.find((edge) => edge.id === proposal.id).status,
    'candidate',
  );
  assert.equal(
    f.graph.review({
      id: proposal.id,
      action: 'confirm',
      reason: '核对。',
      request_id: 'review-retry',
    }).status,
    'confirmed',
  );
});

test('async host callbacks and wrong-scope core snapshots fail before a graph write', async (t) => {
  const f = fixture(t);
  await f.ingest('product.material', '铝合金');
  const asynchronous = openKnowledgeGraph({ ...f.graphOptions, getKnowledge: async () => ({}) });
  t.after(() => asynchronous.close());
  assert.throws(() => asynchronous.read({ entity: product }), { code: 'ASYNC_GRAPH_CALLBACK' });
  assert.throws(() => openKnowledgeGraph({ ...f.graphOptions, writeGuard: async () => true }), {
    code: 'ASYNC_GRAPH_CALLBACK',
  });
  f.modifyKnowledge((value) => ({
    ...value,
    facts: value.facts.map((fact) => ({ ...fact, entity_key: entityKey(secondProduct) })),
  }));
  assert.throws(() => f.graph.read({ entity: product }), { code: 'GRAPH_ENTITY_MISMATCH' });
  assert.equal(f.graph.audit().events.length, 0);
});

test('graph queries have explicit bounded pagination, stable versions and entity isolation', async (t) => {
  const f = fixture(t);
  const { fact } = await f.ingest('product.material', '铝合金');
  for (let i = 0; i < 4; i++) f.graph.propose(materialProposal(fact, { request_id: `page-${i}` }));
  const first = f.graph.read({ entity: product, includeCandidates: true, limit: 2 });
  const second = f.graph.read({
    entity: product,
    includeCandidates: true,
    limit: 2,
    offset: first.next_offset,
  });
  assert.equal(first.total, 5);
  assert.equal(first.edges.length, 2);
  assert.equal(first.nodes.length <= 4, true);
  assert.equal(first.version, second.version);
  assert.ok(first.edges.every((a) => !second.edges.some((b) => a.id === b.id)));
  assert.equal(f.graph.read({ entity: secondProduct, includeCandidates: true }).edges.length, 0);
  assert.throws(() => f.graph.read({ limit: GRAPH_LIMITS.page + 1 }), {
    code: 'INVALID_GRAPH_QUERY',
  });
  assert.throws(() => f.graph.read({ offset: -1 }), { code: 'INVALID_GRAPH_QUERY' });
  assert.throws(() => f.graph.read({ includeHistory: 'true' }), { code: 'INVALID_GRAPH_QUERY' });
  assert.throws(() => f.graph.audit({ limit: 10000 }), { code: 'INVALID_GRAPH_QUERY' });
  for (let i = 0; i < 55; i++) {
    const entity = { type: 'product', id: `extra-${i}`, label: `Extra ${i}` };
    f.registry.set(entityKey(entity), entity);
  }
  const global = f.graph.read();
  assert.equal(global.scope.entities_scanned, GRAPH_LIMITS.entities);
  assert.equal(global.truncated, true);
  assert.equal(global.next_entity_offset, GRAPH_LIMITS.entities);
  assert.equal(f.graph.read({ entity_offset: global.next_entity_offset }).truncated, false);
});
