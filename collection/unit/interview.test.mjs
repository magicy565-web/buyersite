import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createInterviewAgent } from './interview.mjs';
import { openJobStore } from './jobs.mjs';
import { createInformationAgent } from '../agent/index.mjs';
import { entityKey, stableId, KnowledgeError } from '../agent/contracts.mjs';

const principal = { enterpriseId: 'synthetic-interview', actorId: 'operator-a' };
const product = { type: 'product', id: 'A1', label: '测试产品 A1' };
const question = (field, reason = 'missing', extra = {}) => ({
  id: stableId(entityKey(product), field, reason),
  entity_key: entityKey(product),
  field,
  reason,
  question: `请补充 ${field} 的明确值和适用条件。`,
  why: '需要可核对的企业资料。',
  priority: 50,
  candidate_ids: [],
  requested_materials: ['规格表或明确的文字说明'],
  ...extra,
});
function barrier() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
function fixture(t, initial = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'buyersite-interview-'));
  const databasePath = join(directory, 'unit.sqlite');
  const jobs = openJobStore({ databasePath, enterpriseId: principal.enterpriseId });
  const instances = [];
  const state = {
    questions: [question('product.material')],
    facts: [],
    sources: [],
    learning: {},
    ready: false,
    deferred: 0,
    pendingSources: 0,
    deliveries: [],
    ...initial,
  };
  const ingest = async (input) => {
    state.deliveries.push(structuredClone(input));
    const source = {
      source_id: `interview:${stableId(input.request_id)}`,
      revision: '1',
    };
    const job = jobs.enqueue({
      kind: 'analyze',
      args: { source_id: source.source_id, revision: '1', entity: input.entity },
      idempotencyKey: input.request_id,
    });
    return { source, job };
  };
  const options = {
    databasePath,
    principal,
    resolveEntity: (input) => {
      if (entityKey(input) !== entityKey(product))
        throw new KnowledgeError('ENTITY_NOT_FOUND', 'Synthetic unregistered entity');
      return { ...product, aliases: ['注册简称'] };
    },
    getKnowledge: () => ({
      entity: product,
      facts: structuredClone(state.facts),
      sources: structuredClone(state.sources),
      ready: state.ready,
      summary: { deferred: state.deferred, pending_sources: state.pendingSources },
    }),
    getQuestions: () => structuredClone(state.questions),
    getMemory: () => structuredClone(state.learning),
    ingestAnswer: (input) => (state.ingest ? state.ingest(input, ingest) : ingest(input)),
    getJob: jobs.getJob,
  };
  const open = (extra = {}) => {
    const instance = createInterviewAgent({ ...options, ...extra });
    instances.push(instance);
    return instance;
  };
  t.after(() => {
    for (const instance of instances) instance.close();
    jobs.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return { state, jobs, open, options, databasePath };
}
const advance = (agent, session) =>
  agent.advance({ session_id: session.id, expected_version: session.version });
const reply = (agent, session, text, id = 'reply-1') =>
  agent.reply({
    session_id: session.id,
    expected_version: session.version,
    question_id: session.current_question.id,
    request_id: id,
    text,
  });
function finishJob(jobs) {
  const job = jobs.claim({ workerId: 'synthetic-interview-worker' });
  assert.ok(job);
  jobs.complete({ id: job.id, token: job.token, result: { processed: true } });
  return job;
}

test('one targeted question prioritizes conflict, identity, and prerequisites without repeated prompts', async (t) => {
  const f = fixture(t, {
    questions: [
      question('product.moq', 'missing', { priority: 100 }),
      question('product.specifications'),
      question('product.model'),
      question('product.material', 'conflict', { candidate_ids: ['a', 'b'] }),
    ],
  });
  const agent = f.open();
  let session = await agent.createSession({ entity: product, request_id: 'create' });
  assert.equal(session.current_question.reason, 'conflict');
  assert.equal(session.messages.length, 1);
  for (let index = 0; index < 5; index++) {
    const next = await advance(agent, session);
    assert.equal(next.version, session.version);
    assert.equal(next.messages.length, 1);
    session = next;
  }
  f.state.questions = f.state.questions.filter((row) => row.reason !== 'conflict');
  session = await advance(agent, session);
  assert.equal(session.current_question.field, 'product.model');
  f.state.questions = f.state.questions.filter((row) => row.field !== 'product.model');
  session = await advance(agent, session);
  assert.equal(session.current_question.field, 'product.specifications');
  assert.equal(session.status, 'waiting_answer');
  assert.equal(session.readiness.ready, false);
});

test('sessions, goal preferences and strategy survive a separate process while reads stay read-only', async (t) => {
  const f = fixture(t, {
    questions: [question('product.finish'), question('product.packaging')],
  });
  let agent = f.open();
  let session = await agent.createSession({
    entity: product,
    request_id: 'persistent',
    goal_fields: ['product.packaging'],
  });
  assert.equal(session.current_question.field, 'product.packaging');
  session = await agent.feedback({
    session_id: session.id,
    expected_version: session.version,
    field: 'product.finish',
    outcome: 'prioritize',
    reason: '本次先整理表面工艺',
  });
  assert.equal(session.current_question.field, 'product.finish');
  agent.close();
  const child = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import { createInterviewAgent } from ${JSON.stringify(new URL('./interview.mjs', import.meta.url).href)};
       const agent = createInterviewAgent({databasePath:process.argv[1],principal:${JSON.stringify(principal)},
         resolveEntity:() => {},getKnowledge:() => {},getQuestions:() => [],ingestAnswer:() => {}});
       process.stdout.write(JSON.stringify(agent.getSession({session_id:process.argv[2]}))); agent.close();`,
      f.databasePath,
      session.id,
    ],
    { encoding: 'utf8', timeout: 10_000 },
  );
  assert.equal(child.status, 0, child.stderr);
  const recovered = JSON.parse(child.stdout);
  assert.equal(recovered.version, session.version);
  assert.deepEqual(recovered.messages, session.messages);
  assert.equal(recovered.strategy.fields['product.finish'].weight, 400);
  agent = f.open();
  assert.deepEqual(agent.getSession({ session_id: session.id }), recovered);
  assert.equal(agent.listSessions({ entity: product }).length, 1);
  assert.equal(agent.getSession({ session_id: session.id }).version, session.version);
  const next = await agent.createSession({ entity: product, request_id: 'new-session' });
  assert.deepEqual(next.goal_fields, ['product.packaging']);
  assert.equal(next.current_question.field, 'product.finish');
});

test('duplicate create and reply requests do not duplicate turns, sources, or durable jobs', async (t) => {
  const f = fixture(t);
  const agent = f.open();
  const session = await agent.createSession({ entity: product, request_id: 'create' });
  const repeated = await agent.createSession({ entity: product, request_id: 'create' });
  assert.equal(repeated.id, session.id);
  const first = await reply(agent, session, '可能是铝合金，但还需要查规格表。');
  const again = await reply(agent, session, '可能是铝合金，但还需要查规格表。');
  assert.equal(first.version, again.version);
  assert.equal(again.messages.filter((row) => row.role === 'user').length, 1);
  assert.equal(f.state.deliveries.length, 1);
  assert.equal(f.jobs.listJobs().length, 1);
  assert.equal(first.status, 'processing');
  assert.equal(first.pending_answer.delivery, 'delivered');
  await assert.rejects(reply(agent, session, '不锈钢。'), { code: 'IDEMPOTENCY_CONFLICT' });
  await assert.rejects(
    agent.createSession({ entity: product, request_id: 'create', goal_fields: ['product.moq'] }),
    { code: 'IDEMPOTENCY_CONFLICT' },
  );
});

test('outbox recovers a crash after ingestion and before delivery acknowledgement without duplicate jobs', async (t) => {
  const f = fixture(t);
  let lost = true;
  f.state.ingest = async (input, ingest) => {
    const result = await ingest(input);
    if (lost) {
      lost = false;
      input.question_context.question = 'A callback cannot rewrite the persisted prompt';
      throw new KnowledgeError('SYNTHETIC_CRASH', 'Simulated lost acknowledgement');
    }
    return result;
  };
  let agent = f.open();
  const initial = await agent.createSession({ entity: product });
  await assert.rejects(reply(agent, initial, '材质需要核对'), { code: 'SYNTHETIC_CRASH' });
  const interrupted = agent.getSession({ session_id: initial.id });
  assert.equal(interrupted.status, 'processing');
  assert.equal(interrupted.pending_answer.delivery, 'pending');
  assert.equal(interrupted.pending_answer.last_error_code, 'SYNTHETIC_CRASH');
  agent.close();
  agent = f.open();
  const recovered = await advance(agent, interrupted);
  assert.equal(recovered.pending_answer.delivery, 'delivered');
  assert.equal(f.jobs.listJobs().length, 1);
  assert.equal(f.state.deliveries.length, 2);
  assert.equal(f.state.deliveries[0].request_id, f.state.deliveries[1].request_id);
  assert.deepEqual(f.state.deliveries[0].question_context, f.state.deliveries[1].question_context);
  assert.equal(recovered.messages.filter((row) => row.kind === 'answer').length, 1);
});

test('outbox recovers a crash before ingestion and preserves the original unverified answer', async (t) => {
  const f = fixture(t);
  f.state.ingest = async () => {
    throw new KnowledgeError('SYNTHETIC_OFFLINE', 'No ingest callback result');
  };
  let agent = f.open();
  const initial = await agent.createSession({ entity: product });
  await assert.rejects(reply(agent, initial, '两万，可能是月产量。'), {
    code: 'SYNTHETIC_OFFLINE',
  });
  const pending = agent.getSession({ session_id: initial.id });
  assert.equal(f.jobs.listJobs().length, 0);
  agent.close();
  f.state.ingest = null;
  f.state.questions = [];
  f.state.ready = true;
  agent = f.open();
  const recovered = await advance(agent, pending);
  assert.equal(recovered.status, 'processing');
  assert.equal(f.state.deliveries[0].text, '两万，可能是月产量。');
  assert.deepEqual(f.state.deliveries[0].question_context, {
    id: initial.current_question.id,
    field: initial.current_question.field,
    question: initial.current_question.question,
    why: initial.current_question.why,
    requested_materials: initial.current_question.requested_materials,
  });
  assert.equal(recovered.messages[1].authority, 'unverified_conversation');
});

test('optimistic versions reject overlapping replies from different connections', async (t) => {
  const f = fixture(t);
  const first = f.open();
  const second = f.open();
  const session = await first.createSession({ entity: product });
  const results = await Promise.allSettled([
    reply(first, session, '铝合金', 'first-reply'),
    reply(second, session, '不锈钢', 'second-reply'),
  ]);
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
  assert.equal(
    results.find((result) => result.status === 'rejected').reason.code,
    'INTERVIEW_VERSION_CONFLICT',
  );
  assert.equal(f.jobs.listJobs().length, 1);
  const saved = first.getSession({ session_id: session.id });
  assert.equal(saved.messages.filter((row) => row.kind === 'answer').length, 1);
  await assert.rejects(first.pause({ session_id: session.id, expected_version: session.version }), {
    code: 'INTERVIEW_VERSION_CONFLICT',
  });
  await assert.rejects(first.advance({ session_id: session.id }), {
    code: 'INTERVIEW_VERSION_REQUIRED',
  });
});

test('source and candidate changes make a displayed question stale before reply ingestion', async (t) => {
  const f = fixture(t, {
    questions: [question('product.material', 'conflict', { candidate_ids: ['first', 'second'] })],
  });
  const agent = f.open();
  const session = await agent.createSession({ entity: product });
  f.state.questions[0].candidate_ids.push('third');
  await assert.rejects(reply(agent, session, '采用第二个版本'), {
    code: 'INTERVIEW_QUESTION_STALE',
  });
  assert.equal(f.state.deliveries.length, 0);
  assert.equal(agent.getSession({ session_id: session.id }).messages.length, 1);
  const fresh = await advance(agent, session);
  assert.notEqual(fresh.current_question.signature, session.current_question.signature);
  assert.deepEqual(fresh.current_question.candidate_ids, ['first', 'second', 'third']);
});

test('a pause during asynchronous ingestion is preserved when delivery completes', async (t) => {
  const f = fixture(t);
  const entered = barrier();
  const release = barrier();
  f.state.ingest = async (input, ingest) => {
    const result = await ingest(input);
    entered.resolve();
    await release.promise;
    return result;
  };
  const first = f.open();
  const second = f.open();
  const initial = await first.createSession({ entity: product });
  const replying = reply(first, initial, '材质：铝合金');
  await entered.promise;
  const pending = second.getSession({ session_id: initial.id });
  const paused = await second.pause({
    session_id: pending.id,
    expected_version: pending.version,
    reason: '等规格表确认后再继续',
  });
  release.resolve();
  const delivered = await replying;
  assert.equal(delivered.version, paused.version);
  assert.equal(delivered.status, 'paused');
  assert.equal(delivered.paused_reason, '等规格表确认后再继续');
  assert.equal(delivered.pending_answer.delivery, 'delivered');
  const resumed = await second.resume({
    session_id: paused.id,
    expected_version: paused.version,
  });
  assert.equal(resumed.status, 'processing');
  assert.equal(resumed.active_job.id, f.jobs.listJobs()[0].id);
});

test('cancelled worker lease fences every write after an awaited ingestion result', async (t) => {
  const f = fixture(t);
  const ownerJob = f.jobs.enqueue({ kind: 'learn' });
  const owner = f.jobs.claim({ workerId: 'interview-owner' });
  const entered = barrier();
  const release = barrier();
  f.state.ingest = async (input, ingest) => {
    const result = await ingest(input);
    entered.resolve();
    await release.promise;
    return result;
  };
  const agent = f.open({
    writeGuard: () => f.jobs.assertLease({ id: owner.id, token: owner.token }),
  });
  const session = await agent.createSession({ entity: product });
  const replying = reply(agent, session, '材质等待提取');
  await entered.promise;
  const reserved = agent.getSession({ session_id: session.id });
  f.jobs.cancel(ownerJob.id);
  release.resolve();
  await assert.rejects(replying, { code: 'JOB_LEASE_LOST' });
  const unchanged = agent.getSession({ session_id: session.id });
  assert.equal(unchanged.version, reserved.version);
  assert.equal(unchanged.pending_answer.delivery, 'pending');
  assert.equal(unchanged.pending_answer.last_error_code, null);
  const replacement = f.open();
  const recovered = await advance(replacement, unchanged);
  assert.equal(recovered.pending_answer.delivery, 'delivered');
  assert.equal(f.jobs.listJobs().length, 2);
});

test('unknown answers defer unfinished work; explicit resume restores a targeted question', async (t) => {
  const f = fixture(t);
  let agent = f.open();
  let session = await agent.createSession({ entity: product });
  session = await reply(agent, session, '暂时不知道');
  assert.equal(session.status, 'paused');
  assert.equal(session.paused_reason, 'answer_deferred');
  assert.equal(session.readiness.ready, false);
  assert.equal(session.readiness.open_questions, 1);
  assert.equal(session.readiness.locally_deferred_questions, 1);
  assert.equal(f.state.deliveries.length, 0);
  assert.equal((await advance(agent, session)).version, session.version);
  agent.close();
  agent = f.open();
  session = await agent.resume({ session_id: session.id, expected_version: session.version });
  assert.equal(session.status, 'waiting_answer');
  assert.equal(session.current_question.field, 'product.material');
  assert.equal(session.readiness.ready, false);
});

test('unchanged unanswered gaps get one clarification then pause until new material or explicit resume', async (t) => {
  const f = fixture(t);
  const agent = f.open();
  let session = await agent.createSession({ entity: product });
  session = await reply(agent, session, '两万', 'ambiguous-1');
  finishJob(f.jobs);
  session = await advance(agent, session);
  assert.equal(session.current_question.attempt, 2);
  assert.match(session.current_question.question, /明确数值、单位/);
  session = await reply(agent, session, '就是之前说的那个', 'ambiguous-2');
  finishJob(f.jobs);
  session = await advance(agent, session);
  assert.equal(session.status, 'paused');
  assert.equal(session.paused_reason, 'awaiting_new_material');
  assert.equal(session.current_question, null);
  const count = session.messages.length;
  assert.equal((await advance(agent, session)).messages.length, count);
  assert.equal(session.readiness.ready, false);
});

test('structured feedback changes next selection and wording without changing knowledge', async (t) => {
  const f = fixture(t, {
    questions: [
      question('product.finish', 'missing', { priority: 70 }),
      question('product.packaging'),
    ],
  });
  const agent = f.open();
  let session = await agent.createSession({ entity: product });
  assert.equal(session.current_question.field, 'product.finish');
  const initialVersion = session.version;
  session = await agent.feedback({
    session_id: session.id,
    expected_version: session.version,
    outcome: 'not_helpful',
    reason: '请直接告诉我该补哪份资料',
  });
  assert.ok(session.version > initialVersion);
  assert.match(session.current_question.question, /也可以直接补充/);
  session = await agent.feedback({
    session_id: session.id,
    expected_version: session.version,
    outcome: 'later',
  });
  assert.equal(session.current_question.field, 'product.packaging');
  assert.equal(session.readiness.locally_deferred_questions, 1);
  assert.deepEqual(f.state.facts, []);
  const memory = await agent.learningMemory({ session_id: session.id });
  assert.equal(memory.strategy.confirms_facts, false);
  assert.equal(memory.interview.confirms_facts, false);
  assert.equal(memory.confirmed.facts.length, 0);
  assert.deepEqual(memory.aliases.values, ['注册简称']);
});

test('readiness requires current completed knowledge and keeps deferred or missing processing unresolved', async (t) => {
  const f = fixture(t, { questions: [], ready: false, deferred: 1 });
  const agent = f.open();
  let session = await agent.createSession({ entity: product });
  assert.equal(session.status, 'paused');
  assert.equal(session.paused_reason, 'unresolved_knowledge');
  assert.equal(session.readiness.deferred_fields, 1);
  f.state.deferred = 0;
  f.state.ready = true;
  session = await agent.resume({ session_id: session.id, expected_version: session.version });
  assert.equal(session.status, 'completed');
  assert.equal(session.readiness.ready, true);
  f.state.questions = [question('product.material', 'source_unavailable')];
  f.state.ready = false;
  session = await advance(agent, session);
  assert.equal(session.status, 'waiting_answer');
  assert.equal(session.readiness.ready, false);
});

test('failed and cancelled answer jobs remain unfinished and retain recoverable linkage', async (t) => {
  const f = fixture(t);
  const agent = f.open();
  let session = await agent.createSession({ entity: product });
  session = await reply(agent, session, '材质：铝合金');
  f.jobs.cancel(session.active_job.id);
  session = await advance(agent, session);
  assert.equal(session.status, 'paused');
  assert.equal(session.paused_reason, 'answer_job_cancelled');
  assert.equal(session.readiness.ready, false);
  assert.equal(session.pending_answer.delivery, 'delivered');
  assert.equal(session.current_question, null);
});

test('tenant, actor and entity ownership isolate sessions, replies and strategy', async (t) => {
  const f = fixture(t);
  const own = f.open();
  const otherActor = f.open({ principal: { ...principal, actorId: 'operator-b' } });
  const otherTenant = f.open({ principal: { ...principal, enterpriseId: 'synthetic-other' } });
  let session = await own.createSession({ entity: product, request_id: 'same-id' });
  session = await own.feedback({
    session_id: session.id,
    expected_version: session.version,
    outcome: 'prioritize',
  });
  for (const other of [otherActor, otherTenant]) {
    assert.deepEqual(other.listSessions(), []);
    assert.throws(() => other.getSession({ session_id: session.id }), {
      code: 'INTERVIEW_NOT_FOUND',
    });
    await assert.rejects(reply(other, session, '不应访问别人的会话'), {
      code: 'INTERVIEW_NOT_FOUND',
    });
    const isolated = await other.createSession({ entity: product, request_id: 'same-id' });
    assert.notEqual(isolated.id, session.id);
    assert.deepEqual(isolated.strategy.fields, {});
  }
  await assert.rejects(own.createSession({ entity: { ...product, id: 'unregistered' } }), {
    code: 'ENTITY_NOT_FOUND',
  });
  const wrongQuestion = f.open({
    getQuestions: () => [question('product.material', 'missing', { entity_key: 'product:other' })],
  });
  await assert.rejects(wrongQuestion.createSession({ entity: product }), {
    code: 'ENTITY_MISMATCH',
  });
});

test('complete question pagination is required and a foreign learning scope is rejected', async (t) => {
  const f = fixture(t);
  const incomplete = f.open({
    getQuestions: () => ({ questions: f.state.questions, total_open: 10, has_more: true }),
  });
  await assert.rejects(incomplete.createSession({ entity: product }), {
    code: 'INCOMPLETE_QUESTIONS',
  });
  const wrongMemory = f.open({ getMemory: () => ({ entity_key: 'product:another' }) });
  await assert.rejects(wrongMemory.createSession({ entity: product }), { code: 'ENTITY_MISMATCH' });
});

test('real extraction preserves ambiguous answers as candidates until explicit review and correction', async (t) => {
  const f = fixture(t);
  const requirements = [
    {
      field: 'product.material',
      label: '材质',
      priority: 90,
      question: '这个型号使用什么材质？',
      why: '需要明确材质和适用版本。',
      requested_materials: ['规格表'],
    },
    {
      field: 'product.moq',
      label: '起订量',
      priority: 60,
      question: '起订量是多少？请注明单位。',
      why: '不能从包装数量推断。',
      requested_materials: ['起订条件'],
    },
  ];
  let core = createInformationAgent({
    databasePath: f.databasePath,
    principal,
    requirements,
    provider: {
      async extract({ segments }) {
        return {
          facts: [
            {
              field: 'product.material',
              value: '铝合金',
              confidence: 0.45,
              evidence: [{ segment_id: segments[0].id, quote: segments[0].text }],
            },
          ],
          questions: [],
        };
      },
    },
  });
  t.after(() => core.close());
  const coreOptions = {
    getKnowledge: (entity) => core.getKnowledge({ entity }),
    getQuestions: (entity) => core.getNextQuestions({ entity, limit: 100 }),
    getMemory: (entity) => ({
      ...core.getKnowledge({ entity }).learning,
      registered_aliases: ['登记名'],
    }),
    async ingestAnswer(input) {
      const source = {
        source_id: `interview:${stableId(input.request_id)}`,
        revision: '1',
        enterprise_id: principal.enterpriseId,
        entity: input.entity,
        filename: 'unverified-interview-answer.txt',
        media_type: 'text/plain',
        source_kind: 'user-answer',
        bytes: Buffer.from(input.text),
      };
      await core.ingestAsset(source, { analyze: false });
      const job = f.jobs.enqueue({
        kind: 'analyze',
        args: { source_id: source.source_id, revision: '1', entity: input.entity },
        idempotencyKey: input.request_id,
      });
      return { source, job };
    },
  };
  let agent = f.open(coreOptions);
  let session = await agent.createSession({ entity: product });
  session = await reply(agent, session, '应该是铝合金，也可能是不锈钢，要核对规格表。');
  assert.equal(core.getKnowledge({ entity: product }).facts.length, 0);
  const job = f.jobs.claim({ workerId: 'real-core-worker' });
  await core.analyzeSource(job.args);
  f.jobs.complete({ id: job.id, token: job.token });
  session = await advance(agent, session);
  assert.equal(session.status, 'waiting_review');
  assert.equal(session.current_question, null);
  let knowledge = core.getKnowledge({ entity: product });
  assert.equal(knowledge.facts.length, 1);
  assert.equal(knowledge.facts[0].status, 'candidate');
  assert.equal(session.review_required.fact_ids[0], knowledge.facts[0].id);
  assert.equal((await agent.learningMemory({ session_id: session.id })).confirmed.facts.length, 0);
  core.reviewFact({
    entity: product,
    fact_id: knowledge.facts[0].id,
    action: 'correct',
    value: '不锈钢',
    reason: '规格表确认当前版本为不锈钢',
    request_id: 'explicit-review',
  });
  session = await advance(agent, session);
  assert.equal(session.status, 'waiting_answer');
  assert.equal(session.current_question.field, 'product.moq');
  agent.close();
  core.close();
  core = createInformationAgent({ databasePath: f.databasePath, principal, requirements });
  agent = f.open(coreOptions);
  const memory = await agent.learningMemory({ session_id: session.id });
  knowledge = core.getKnowledge({ entity: product });
  assert.equal(knowledge.facts.filter((fact) => fact.status === 'confirmed').length, 1);
  assert.equal(memory.confirmed.facts[0].value, '不锈钢');
  assert.equal(memory.corrections.examples[0].previous_value, '铝合金');
  assert.equal(memory.corrections.examples[0].corrected_value, '不锈钢');
  assert.equal(
    memory.interview.turns.find((turn) => turn.role === 'user').text,
    '应该是铝合金，也可能是不锈钢，要核对规格表。',
  );
  assert.deepEqual(memory.aliases.values, ['注册简称', '登记名']);
  assert.equal(memory.strategy.confirms_facts, false);
  assert.equal(agent.getSession({ session_id: session.id }).current_question.field, 'product.moq');
});
