import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createUnitServer } from './server.mjs';
import { createUnitWorker } from './worker.mjs';
import { createFixtureProvider } from './evaluation.mjs';

const access = Object.fromEntries(
  ['viewer', 'operator', 'otherOperator', 'reviewer'].map((name) => [
    name,
    `synthetic-learning-http-${name}-credential`.padEnd(48, '_'),
  ]),
);
const tokens = Object.entries(access).map(([name, token]) => ({
  token,
  role: name === 'otherOperator' ? 'operator' : name,
  actorId: `http-${name}`,
}));
const product = { type: 'product', id: 'A1', label: 'A1 灯具' };
const materialGoal = [
  {
    field: 'product.material',
    label: '材质',
    priority: 100,
    question: '请说明材质及适用版本。',
    why: '保留产品条件。',
    requested_materials: ['材质说明'],
  },
];

function request(base, path, { method = 'GET', actor = 'viewer', body } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = httpRequest(
      new URL(path, base),
      {
        method,
        headers: {
          Authorization: `Bearer ${access[actor]}`,
          ...(payload === undefined
            ? {}
            : {
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(payload),
              }),
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('error', reject);
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          try {
            resolve({ status: res.statusCode, json: JSON.parse(text), text });
          } catch (error) {
            reject(error);
          }
        });
      },
    );
    req.setTimeout(10000, () => req.destroy(new Error('HTTP test request timed out')));
    req.on('error', reject);
    req.end(payload);
  });
}

async function fixture(t, options = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'learning-http-'));
  const app = createUnitServer({
    databasePath: join(directory, 'knowledge.sqlite'),
    enterpriseId: 'learning-http-tenant',
    tokens,
    provider: createFixtureProvider(),
    ...options,
  });
  const base = await app.listen({ port: 0 });
  const worker = createUnitWorker({
    jobs: app.jobs,
    createUnit: app.createWorkerUnit,
    workerId: 'learning-http-worker',
  });
  t.after(async () => {
    await worker.stop();
    await app.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const api = (path, config) => request(base, path, config);
  const registered = await api('/v1/entities', {
    method: 'POST',
    actor: 'operator',
    body: { entity: product },
  });
  assert.equal(registered.status, 200, registered.text);
  return { app, worker, api };
}

async function upload(
  f,
  { value = '304 钢，仅标准版本。', requestId = 'material-source', confirm = true } = {},
) {
  const response = await f.api('/v1/uploads', {
    method: 'POST',
    actor: 'operator',
    body: {
      entity: product,
      request_id: requestId,
      filename: `${requestId}.txt`,
      media_type: 'text/plain',
      base64: Buffer.from(`材质：${value}`).toString('base64'),
    },
  });
  assert.equal(response.status, 200, response.text);
  const job = await f.worker.runOnce();
  assert.equal(job.status, 'succeeded', job.last_error_code);
  const knowledge = await f.api('/v1/knowledge?entity=product%3AA1');
  const fact = knowledge.json.data.facts.find(
    (item) => item.value === value && item.status === 'candidate',
  );
  assert.ok(fact);
  if (confirm) {
    const reviewed = await f.api('/v1/review', {
      method: 'POST',
      actor: 'reviewer',
      body: { entity: product, fact_id: fact.id, action: 'confirm', reason: '已核对原始资料。' },
    });
    assert.equal(reviewed.status, 200, reviewed.text);
  }
  return { fact, source: response.json.data.source };
}

function proposal(fact, requestId = 'graph-proposal') {
  return {
    subject: product,
    predicate: 'describes_material',
    object: { type: 'material', label: fact.value },
    evidence: [{ entity: product, fact_id: fact.id }],
    reason: '完整保留材质说明及适用版本。',
    request_id: requestId,
  };
}

test('HTTP graph roles separate proposal, fact review and relationship confirmation', async (t) => {
  const f = await fixture(t);
  const { fact } = await upload(f, { confirm: false });
  const body = proposal(fact);
  const viewerProposal = await f.api('/v1/graph/propose', {
    method: 'POST',
    actor: 'viewer',
    body,
  });
  assert.equal(viewerProposal.status, 403);
  const proposed = await f.api('/v1/graph/propose', { method: 'POST', actor: 'operator', body });
  assert.equal(proposed.status, 200, proposed.text);
  assert.equal(proposed.json.data.status, 'candidate');
  assert.equal(proposed.json.data.created_by, 'http-operator');
  const review = {
    id: proposed.json.data.id,
    action: 'confirm',
    reason: '核对资料和适用条件。',
    request_id: 'confirm-graph',
  };
  for (const actor of ['viewer', 'operator']) {
    const denied = await f.api('/v1/graph/review', { method: 'POST', actor, body: review });
    assert.equal(denied.status, 403);
    assert.equal(denied.json.error.code, 'FORBIDDEN');
  }
  const premature = await f.api('/v1/graph/review', {
    method: 'POST',
    actor: 'reviewer',
    body: review,
  });
  assert.equal(premature.status, 400);
  assert.equal(premature.json.error.code, 'GRAPH_EVIDENCE_UNAVAILABLE');
  const confirmedFact = await f.api('/v1/review', {
    method: 'POST',
    actor: 'reviewer',
    body: { entity: product, fact_id: fact.id, action: 'confirm', reason: '确认事实及来源。' },
  });
  assert.equal(confirmedFact.status, 200, confirmedFact.text);
  const confirmed = await f.api('/v1/graph/review', {
    method: 'POST',
    actor: 'reviewer',
    body: review,
  });
  assert.equal(confirmed.status, 200, confirmed.text);
  assert.equal(confirmed.json.data.reviewed_by, 'http-reviewer');
  assert.equal(confirmed.json.data.usable, true);
  const current = await f.api('/v1/graph?entity=product%3AA1', { actor: 'viewer' });
  assert.equal(current.json.data.edges.length, 2);
  assert.ok(current.json.data.edges.every((edge) => edge.usable && edge.status === 'confirmed'));
  const audit = await f.api('/v1/audit', { actor: 'reviewer' });
  assert.deepEqual(
    audit.json.data.graph.events.map((event) => event.actor_id),
    ['http-reviewer', 'http-operator'],
  );
});

test('HTTP reviewer cannot approve retired evidence and history remains explicitly blocked', async (t) => {
  const f = await fixture(t);
  const { fact, source } = await upload(f);
  const proposed = await f.api('/v1/graph/propose', {
    method: 'POST',
    actor: 'operator',
    body: proposal(fact),
  });
  assert.equal(proposed.status, 200, proposed.text);
  const retired = await f.api('/v1/source/retire', {
    method: 'POST',
    actor: 'operator',
    body: { source_id: source.source_id, revision: source.revision, reason: '已撤回旧资料。' },
  });
  assert.equal(retired.status, 200, retired.text);
  const reviewed = await f.api('/v1/graph/review', {
    method: 'POST',
    actor: 'reviewer',
    body: { id: proposed.json.data.id, action: 'confirm', reason: '试图审核旧资料。' },
  });
  assert.equal(reviewed.status, 400);
  assert.equal(reviewed.json.error.code, 'GRAPH_EVIDENCE_UNAVAILABLE');
  for (const suffix of ['', '&includeCandidates=true']) {
    const current = await f.api(`/v1/graph?entity=product%3AA1${suffix}`);
    assert.equal(current.json.data.edges.length, 0);
  }
  const history = await f.api('/v1/graph?entity=product%3AA1&includeHistory=true');
  assert.equal(history.json.data.edges.length, 2);
  assert.ok(
    history.json.data.edges.every(
      (edge) => !edge.usable && edge.stale && edge.blocked_reasons.includes('EVIDENCE_STALE'),
    ),
  );
  assert.ok(history.json.data.edges.every((edge) => edge.evidence_snapshot.length));
});

test('HTTP profile selection enforces the entity type before any entity mutation', async (t) => {
  const f = await fixture(t);
  const profiles = await f.api('/v1/profiles?type=product');
  assert.equal(profiles.status, 200, profiles.text);
  assert.ok(profiles.json.data.items.every((profile) => profile.entity_type === 'product'));
  const mismatched = await f.api('/v1/entities', {
    method: 'POST',
    actor: 'operator',
    body: { entity: { type: 'product', id: 'B2' }, profile_id: 'company.manufacturing' },
  });
  assert.equal(mismatched.status, 400);
  assert.equal(mismatched.json.error.code, 'PROFILE_ENTITY_MISMATCH');
  assert.ok(!(await f.api('/v1/entities')).json.data.items.some((entity) => entity.id === 'B2'));
  const selected = await f.api('/v1/entities', {
    method: 'POST',
    actor: 'operator',
    body: { entity: product, profile_id: 'product.application' },
  });
  assert.equal(selected.status, 200, selected.text);
  const questions = await f.api('/v1/questions?entity=product%3AA1');
  assert.ok(
    questions.json.data.questions.some(
      (question) => question.field === 'product.operating_conditions',
    ),
  );
  assert.ok(
    questions.json.data.questions.every((question) => question.field.startsWith('product.')),
  );
});

test('HTTP diagnostics and evaluation reads are empty until explicit queued jobs execute', async (t) => {
  const f = await fixture(t);
  const diagnostics = await f.api('/v1/diagnostics');
  const evaluation = await f.api('/v1/evaluation');
  assert.equal(diagnostics.status, 200);
  assert.equal(diagnostics.json.data.report, null);
  assert.equal(evaluation.json.data, null);
  const denied = await f.api('/v1/jobs', {
    method: 'POST',
    actor: 'viewer',
    body: { kind: 'evaluate', args: { mode: 'fixture' }, request_id: 'viewer-evaluation' },
  });
  assert.equal(denied.status, 403);
  for (const [kind, args] of [
    ['diagnose', { verifyCapabilities: false }],
    ['evaluate', { mode: 'fixture' }],
  ]) {
    const enqueued = await f.api('/v1/jobs', {
      method: 'POST',
      actor: 'operator',
      body: { kind, args, request_id: `explicit-${kind}` },
    });
    assert.equal(enqueued.status, 200, enqueued.text);
    const pending = await f.api(kind === 'diagnose' ? '/v1/diagnostics' : '/v1/evaluation');
    assert.equal(kind === 'diagnose' ? pending.json.data.report : pending.json.data, null);
    const job = await f.worker.runOnce();
    assert.equal(job.id, enqueued.json.data.id);
    assert.equal(job.status, 'succeeded', job.last_error_code);
  }
  const checked = (await f.api('/v1/diagnostics')).json.data.report;
  assert.ok(checked.checked_at);
  const extraction = checked.processors.find((processor) => processor.capability === 'extraction');
  assert.equal(extraction.configured, true);
  assert.equal(
    extraction.capability_verified,
    false,
    'Configuration alone is not a verified model capability',
  );
  const evaluated = (await f.api('/v1/evaluation')).json.data;
  assert.equal(evaluated.mode, 'fixture');
  assert.equal(evaluated.passed, 6);
});

test('HTTP graph pagination exposes complete cursors and rejects numeric range violations', async (t) => {
  const f = await fixture(t);
  const { fact } = await upload(f);
  for (let i = 0; i < 3; i++) {
    const response = await f.api('/v1/graph/propose', {
      method: 'POST',
      actor: 'operator',
      body: proposal(fact, `paging-${i}`),
    });
    assert.equal(response.status, 200, response.text);
  }
  const current = (await f.api('/v1/graph?entity=product%3AA1&includeCandidates=false')).json.data;
  assert.equal(current.total, 1);
  const first = (await f.api('/v1/graph?entity=product%3AA1&includeCandidates=true&limit=2')).json
    .data;
  assert.equal(first.total, 4);
  assert.equal(first.edges.length, 2);
  assert.equal(first.next_offset, 2);
  assert.equal(first.has_more, true);
  const second = (
    await f.api(
      `/v1/graph?entity=product%3AA1&includeCandidates=true&limit=2&offset=${first.next_offset}`,
    )
  ).json.data;
  assert.equal(second.edges.length, 2);
  assert.equal(second.next_offset, null);
  assert.equal(second.has_more, false);
  assert.equal(first.version, second.version);
  assert.ok(first.edges.every((edge) => !second.edges.some((other) => edge.id === other.id)));
  for (const query of [
    'limit=101',
    'limit=0',
    'offset=5001',
    'offset=-1',
    'offset=1.5',
    'entity_offset=1001',
  ]) {
    const response = await f.api(`/v1/graph?entity=product%3AA1&${query}`);
    assert.equal(response.status, 400, query);
    assert.equal(response.json.error.code, 'INVALID_INPUT');
  }
});

test('HTTP graph boolean queries reject ambiguous values instead of silently disabling requested data', async (t) => {
  const f = await fixture(t);
  for (const name of ['includeCandidates', 'includeHistory']) {
    for (const value of ['maybe', '1', 'TRUE', '']) {
      const response = await f.api(`/v1/graph?entity=product%3AA1&${name}=${value}`);
      assert.equal(response.status, 400, `${name}=${value} must be a typed query error`);
      assert.equal(response.json.error.code, 'INVALID_INPUT');
    }
    for (const value of ['true', 'false'])
      assert.equal((await f.api(`/v1/graph?entity=product%3AA1&${name}=${value}`)).status, 200);
  }
});

test('HTTP interviews are actor-owned across operator and reviewer tokens and replies remain candidates', async (t) => {
  const f = await fixture(t, { requirements: materialGoal });
  const createBody = { entity: product, request_id: 'same-client-request' };
  const viewerCreate = await f.api('/v1/interviews', {
    method: 'POST',
    actor: 'viewer',
    body: createBody,
  });
  assert.equal(viewerCreate.status, 403);
  const created = await f.api('/v1/interviews', {
    method: 'POST',
    actor: 'operator',
    body: createBody,
  });
  assert.equal(created.status, 200, created.text);
  const session = created.json.data;
  assert.equal(session.actor_id, 'http-operator');
  assert.equal(session.status, 'waiting_answer');
  const other = await f.api('/v1/interviews', {
    method: 'POST',
    actor: 'otherOperator',
    body: createBody,
  });
  assert.equal(other.status, 200, other.text);
  assert.notEqual(
    other.json.data.id,
    session.id,
    'Identical client request IDs are isolated by actor',
  );
  const replyBody = {
    session_id: session.id,
    expected_version: session.version,
    question_id: session.current_question.id,
    text: '材质：304 钢，仅标准版。',
    request_id: 'reply-own-session',
  };
  for (const path of [
    '/v1/interviews',
    `/v1/interview?session_id=${session.id}`,
    `/v1/interview/memory?session_id=${session.id}`,
  ])
    assert.equal((await f.api(path, { actor: 'viewer' })).status, 403);
  for (const actor of ['otherOperator', 'reviewer']) {
    for (const path of [
      `/v1/interview?session_id=${session.id}`,
      `/v1/interview/memory?session_id=${session.id}`,
    ]) {
      const denied = await f.api(path, { actor });
      assert.equal(denied.status, 404);
      assert.equal(denied.json.error.code, 'INTERVIEW_NOT_FOUND');
    }
    for (const path of ['/v1/interview/reply', '/v1/interview/advance']) {
      const denied = await f.api(path, { method: 'POST', actor, body: replyBody });
      assert.equal(denied.status, 404);
      assert.equal(denied.json.error.code, 'INTERVIEW_NOT_FOUND');
    }
  }
  assert.equal(f.app.jobs.listJobs().length, 0);
  const ownList = await f.api('/v1/interviews?entity=product%3AA1', { actor: 'operator' });
  assert.deepEqual(
    ownList.json.data.items.map((row) => row.id),
    [session.id],
  );
  const otherList = await f.api('/v1/interviews?entity=product%3AA1&actor_id=http-operator', {
    actor: 'otherOperator',
  });
  assert.deepEqual(
    otherList.json.data.items.map((row) => row.id),
    [other.json.data.id],
  );
  const spoofed = await f.api('/v1/interview/reply', {
    method: 'POST',
    actor: 'otherOperator',
    body: { ...replyBody, actor_id: 'http-operator' },
  });
  assert.equal(spoofed.status, 400);
  assert.equal(spoofed.json.error.code, 'HOST_CONFIGURATION_FORBIDDEN');
  const replied = await f.api('/v1/interview/reply', {
    method: 'POST',
    actor: 'operator',
    body: replyBody,
  });
  assert.equal(replied.status, 200, replied.text);
  assert.equal(replied.json.data.status, 'processing');
  const replay = await f.api('/v1/interview/reply', {
    method: 'POST',
    actor: 'operator',
    body: replyBody,
  });
  assert.equal(replay.status, 200, replay.text);
  assert.equal(f.app.jobs.listJobs().length, 1);
  assert.equal((await f.worker.runOnce()).status, 'succeeded');
  const knowledge = (await f.api('/v1/knowledge?entity=product%3AA1')).json.data;
  assert.equal(knowledge.facts.length, 1);
  assert.equal(knowledge.facts[0].status, 'candidate');
  assert.equal((await f.api('/v1/knowledge/export?entity=product%3AA1')).json.data.facts.length, 0);
  const advanced = await f.api('/v1/interview/advance', {
    method: 'POST',
    actor: 'operator',
    body: { session_id: session.id, expected_version: replay.json.data.version },
  });
  assert.equal(advanced.status, 200, advanced.text);
  assert.equal(advanced.json.data.status, 'waiting_review');
});
