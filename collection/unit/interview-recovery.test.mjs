import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createKnowledgeUnit } from './index.mjs';
import { createInterviewAgent } from './interview.mjs';
import { openJobStore } from './jobs.mjs';
import { entityKey, KnowledgeError, sha256, stableId } from '../agent/contracts.mjs';

const principal = { enterpriseId: 'synthetic-interview-recovery', actorId: 'operator' };
const product = { type: 'product', id: 'A1', label: 'Original A1' };
const requirements = [
  {
    field: 'product.material',
    label: '材质',
    priority: 100,
    question: '这个型号的材质是什么？',
    why: '材质需要明确的来源。',
    requested_materials: ['规格表'],
  },
];
function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'buyersite-interview-recovery-'));
  const databasePath = join(directory, 'unit.sqlite');
  const jobs = openJobStore({ databasePath, enterpriseId: principal.enterpriseId });
  const extractedTexts = [];
  const extractedContexts = [];
  const provider = {
    async extract({ segments, learning }) {
      extractedTexts.push(...segments.map((segment) => segment.text));
      extractedContexts.push(structuredClone(learning?.source_question ?? null));
      const segment = segments.find((row) => row.text.includes('铝合金'));
      return {
        facts: segment
          ? [
              {
                field: 'product.material',
                value: '铝合金',
                confidence: 0.4,
                evidence: [{ segment_id: segment.id, quote: segment.text }],
              },
            ]
          : [],
        questions: [],
      };
    },
  };
  let unit = createKnowledgeUnit({ databasePath, principal, jobs, requirements, provider });
  unit.registerEntity({ entity: product });
  t.after(() => {
    unit.close();
    jobs.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return {
    databasePath,
    jobs,
    extractedTexts,
    extractedContexts,
    get unit() {
      return unit;
    },
    reopen() {
      unit.close();
      unit = createKnowledgeUnit({ databasePath, principal, jobs, requirements, provider });
      return unit;
    },
  };
}
const upload = (text, request_id, extra = {}) => ({
  filename: 'answer.txt',
  media_type: 'text/plain',
  base64: Buffer.from(text).toString('base64'),
  entity: product,
  request_id,
  ...extra,
});

test('accepted answer outbox survives a closed question and still produces only a candidate', async (t) => {
  const f = fixture(t);
  const interrupted = createInterviewAgent({
    databasePath: f.databasePath,
    principal,
    resolveEntity: () => product,
    getKnowledge: f.unit.knowledge,
    getQuestions: f.unit.questions,
    getMemory: (entity) => f.unit.knowledge(entity).learning,
    getJob: f.jobs.getJob,
    ingestAnswer: () => {
      throw new KnowledgeError('SYNTHETIC_CRASH', 'Crash before upload reservation');
    },
  });
  t.after(() => interrupted.close());
  const initial = await interrupted.createSession({ entity: product, request_id: 'create' });
  const answer = '可能是铝合金，需要核对适用版本。';
  const reply = {
    session_id: initial.id,
    expected_version: initial.version,
    question_id: initial.current_question.id,
    request_id: 'reply-before-crash',
    text: answer,
  };
  await assert.rejects(interrupted.reply(reply), { code: 'SYNTHETIC_CRASH' });
  assert.equal(f.jobs.listJobs().length, 0);
  const pending = interrupted.getSession({ session_id: initial.id });
  assert.equal(pending.pending_answer.delivery, 'pending');
  interrupted.close();
  f.unit.answer({
    entity: product,
    question_id: initial.current_question.id,
    request_id: 'explicit-reviewer-answer',
    answer: '不锈钢',
    reason: '人工核对当前规格表。',
  });
  assert.equal(f.unit.questions(product).total_open, 0);
  // The normal upload route still requires an open supplemental question.
  await assert.rejects(
    f.unit.upload(
      upload(answer, 'ordinary-closed-question', {
        question_id: initial.current_question.id,
        acceptedInterview: true,
      }),
    ),
    { code: 'QUESTION_NOT_OPEN' },
  );
  f.reopen();
  const recovered = await f.unit.interview.advance({
    session_id: pending.id,
    expected_version: pending.version,
  });
  assert.equal(recovered.status, 'processing');
  assert.equal(recovered.pending_answer.delivery, 'delivered');
  assert.equal(f.jobs.listJobs().length, 1);
  const queued = f.jobs.listJobs()[0];
  assert.equal(queued.args.question_id, initial.current_question.id);
  assert.equal(entityKey(queued.args.entity), entityKey(product));
  f.reopen();
  const job = f.jobs.claim({ workerId: 'synthetic-recovery-worker' });
  await f.unit.analyze(job.args);
  f.jobs.complete({ id: job.id, token: job.token });
  assert.ok(f.extractedTexts.includes(answer));
  assert.deepEqual(f.extractedContexts[0], {
    id: initial.current_question.id,
    field: initial.current_question.field,
    question: initial.current_question.question,
    why: initial.current_question.why,
    requested_materials: initial.current_question.requested_materials,
  });
  const knowledge = f.unit.knowledge(product);
  assert.deepEqual(
    knowledge.facts.filter((fact) => fact.status === 'confirmed').map((fact) => fact.value),
    ['不锈钢'],
  );
  assert.deepEqual(
    knowledge.facts.filter((fact) => fact.status === 'candidate').map((fact) => fact.value),
    ['铝合金'],
  );
  assert.equal(
    knowledge.facts.find((fact) => fact.status === 'candidate').evidence[0].quote,
    answer,
  );
  const reviewed = await f.unit.interview.advance({
    session_id: recovered.id,
    expected_version: recovered.version,
  });
  assert.equal(reviewed.status, 'waiting_review');
  assert.equal(reviewed.readiness.ready, false);
  const replay = await f.unit.interview.reply(reply);
  assert.equal(replay.version, reviewed.version);
  assert.equal(f.jobs.listJobs().length, 1);
  assert.equal(replay.messages.filter((row) => row.kind === 'answer').length, 1);
});

test('upload replay remains idempotent after the registered display label changes', async (t) => {
  const f = fixture(t);
  const request = upload('原始回答', 'stable-label');
  const first = await f.unit.upload(request);
  f.unit.registerEntity({ entity: { ...product, label: 'Renamed A1' } });
  f.reopen();
  const replay = await f.unit.upload(request);
  assert.equal(replay.job.id, first.job.id);
  assert.equal(replay.source.source_id, first.source.source_id);
  assert.equal(f.jobs.listJobs().length, 1);
  await assert.rejects(
    f.unit.upload({ ...request, base64: Buffer.from('Different text').toString('base64') }),
    { code: 'REQUEST_CONFLICT' },
  );
});

test('legacy upload receipt replays through original binding after a rename without weakening content checks', async (t) => {
  const f = fixture(t);
  const request = upload('历史回答', 'legacy-label');
  const first = await f.unit.upload(request);
  const db = new DatabaseSync(f.databasePath);
  const legacyDigest = stableId(
    request.filename,
    request.media_type,
    sha256(Buffer.from('历史回答')),
    product,
    null,
  );
  db.prepare('UPDATE ku_receipts SET digest=? WHERE tenant=? AND id=?').run(
    legacyDigest,
    principal.enterpriseId,
    `upload:${principal.actorId}:${request.request_id}`,
  );
  db.close();
  f.unit.registerEntity({ entity: { ...product, label: 'Renamed A1' } });
  f.reopen();
  // String keys do not carry the old label; compatibility must use the stored binding.
  const replay = await f.unit.upload({ ...request, entity: entityKey(product) });
  assert.equal(replay.job.id, first.job.id);
  assert.equal(f.jobs.listJobs().length, 1);
  await assert.rejects(
    f.unit.upload({ ...request, entity: entityKey(product), filename: 'Changed.txt' }),
    { code: 'REQUEST_CONFLICT' },
  );
});

test('interview planning consumes the full list when an entity has more than 100 questions', async (t) => {
  const f = fixture(t);
  for (let index = 0; index < 101; index++)
    await f.unit.upload(upload(`待解析的原始资料 ${index}`, `pagination-${index}`));
  const firstPage = f.unit.questions(product);
  assert.equal(firstPage.has_more, true);
  assert.equal(firstPage.questions.length, 100);
  assert.ok(firstPage.total_open > 100);
  const session = await f.unit.interview.createSession({
    entity: product,
    request_id: 'many-questions',
  });
  assert.equal(session.status, 'waiting_answer');
  assert.equal(session.readiness.open_questions, firstPage.total_open);
  assert.equal(session.readiness.ready, false);
  assert.equal(session.messages.length, 1);
});
