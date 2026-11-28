import { DatabaseSync } from 'node:sqlite';
import { chmodSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  KnowledgeError,
  entityKey,
  fieldName,
  normalizeEntity,
  requireText,
  stableId,
} from '../agent/contracts.mjs';
import {
  buildInterviewMemory,
  interviewQuestionSignature,
  rankInterviewQuestions,
} from './learning-memory.mjs';

const MAX_TURNS = 600;
const MAX_ASKS = 2;
const JOB_PENDING = new Set(['queued', 'running', 'retry_wait']);
const JOB_DONE = new Set(['succeeded', 'failed', 'cancelled']);
const UNKNOWN_ANSWER =
  /^(?:我(?:们)?(?:也)?(?:暂时)?不(?:知道|清楚|确定)|(?:暂时)?不(?:知道|清楚|确定)|稍后(?:再)?补(?:充)?|以后再(?:说|补)|先跳过|待补充)[。.!！]?$/u;
const decode = (row) => (row ? JSON.parse(row.data) : null);
const array = (value) => (Array.isArray(value) ? value : []);
const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);
const fail = (code, message) => {
  throw new KnowledgeError(code, message);
};

/**
 * Durable, actor-scoped interviews. Free text is always ingested as unverified source material.
 * The ingest callback must deduplicate its request_id and use the same write guard for its writes.
 * question_context preserves the displayed prompt as untrusted interpretation context, not evidence.
 * No callback is allowed to turn an interview answer directly into a confirmed fact.
 */
export function createInterviewAgent({
  databasePath,
  principal,
  resolveEntity,
  getKnowledge,
  getQuestions,
  getMemory = () => ({}),
  ingestAnswer,
  getJob,
  writeGuard = () => {},
  now = Date.now,
}) {
  requireText(databasePath, 'databasePath', 4096);
  const tenant = requireText(principal?.enterpriseId, 'enterpriseId', 200);
  const actor = requireText(principal?.actorId, 'actorId', 200);
  for (const [name, callback] of Object.entries({
    resolveEntity,
    getKnowledge,
    getQuestions,
    getMemory,
    ingestAnswer,
    writeGuard,
    now,
  }))
    if (typeof callback !== 'function') fail('INVALID_INPUT', `${name} must be a function`);
  if (getJob != null && typeof getJob !== 'function')
    fail('INVALID_INPUT', 'getJob must be a function');
  if (databasePath !== ':memory:')
    mkdirSync(dirname(databasePath), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(databasePath);
  if (databasePath !== ':memory:') chmodSync(databasePath, 0o600);
  db.exec(`
    PRAGMA journal_mode=WAL;
    PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS ku_interview_sessions (
      tenant TEXT NOT NULL, actor TEXT NOT NULL, id TEXT NOT NULL,
      entity_key TEXT NOT NULL, version INTEGER NOT NULL, data TEXT NOT NULL,
      PRIMARY KEY(tenant,actor,id)
    );
    CREATE TABLE IF NOT EXISTS ku_interview_turns (
      tenant TEXT NOT NULL, actor TEXT NOT NULL, session_id TEXT NOT NULL,
      id TEXT NOT NULL, sequence INTEGER NOT NULL, data TEXT NOT NULL,
      PRIMARY KEY(tenant,actor,id), UNIQUE(tenant,actor,session_id,sequence)
    );
    CREATE TABLE IF NOT EXISTS ku_interview_requests (
      tenant TEXT NOT NULL, actor TEXT NOT NULL, id TEXT NOT NULL,
      session_id TEXT NOT NULL, digest TEXT NOT NULL, data TEXT NOT NULL,
      PRIMARY KEY(tenant,actor,id)
    );
    CREATE TABLE IF NOT EXISTS ku_interview_strategy (
      tenant TEXT NOT NULL, actor TEXT NOT NULL, entity_key TEXT NOT NULL, data TEXT NOT NULL,
      PRIMARY KEY(tenant,actor,entity_key)
    );
    CREATE INDEX IF NOT EXISTS ku_interview_sessions_entity
      ON ku_interview_sessions(tenant,actor,entity_key);
  `);
  let closed = false;

  const timestamp = () => new Date(now()).toISOString();
  function guard() {
    const result = writeGuard();
    if (result && typeof result.then === 'function') {
      // Transactions cannot await; use the unit's synchronous cancellation/lease guard.
      Promise.resolve(result).catch(() => {});
      fail('INVALID_WRITE_GUARD', 'Interview writeGuard must be synchronous');
    }
    if (result === false)
      fail('WRITE_GUARD_REJECTED', 'This execution no longer owns the write lease');
  }
  function transaction(callback) {
    guard();
    db.exec('BEGIN IMMEDIATE');
    try {
      guard();
      const result = callback();
      guard();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  function readSession(id) {
    requireText(id, 'session_id', 200);
    const value = decode(
      db
        .prepare('SELECT data FROM ku_interview_sessions WHERE tenant=? AND actor=? AND id=?')
        .get(tenant, actor, id),
    );
    if (!value) fail('INTERVIEW_NOT_FOUND', 'This interview is not available to this actor');
    return value;
  }
  function expect(id, version) {
    if (!Number.isSafeInteger(version) || version < 1)
      fail('INTERVIEW_VERSION_REQUIRED', 'Provide the current interview expected_version');
    const session = readSession(id);
    if (session.version !== version)
      fail('INTERVIEW_VERSION_CONFLICT', 'The interview changed; reload before making this change');
    return session;
  }
  function saveSession(session, previousVersion) {
    const value = { ...session, version: previousVersion + 1, updated_at: timestamp() };
    const result = db
      .prepare(
        'UPDATE ku_interview_sessions SET version=?,data=? WHERE tenant=? AND actor=? AND id=? AND version=?',
      )
      .run(value.version, JSON.stringify(value), tenant, actor, value.id, previousVersion);
    if (result.changes !== 1)
      fail('INTERVIEW_VERSION_CONFLICT', 'The interview changed; reload before making this change');
    return value;
  }
  function strategyFor(key) {
    return (
      decode(
        db
          .prepare(
            'SELECT data FROM ku_interview_strategy WHERE tenant=? AND actor=? AND entity_key=?',
          )
          .get(tenant, actor, key),
      ) ?? { goal_fields: [], fields: {}, feedback: [] }
    );
  }
  function saveStrategy(key, strategy) {
    db.prepare('INSERT OR REPLACE INTO ku_interview_strategy VALUES (?,?,?,?)').run(
      tenant,
      actor,
      key,
      JSON.stringify(strategy),
    );
  }
  function receipt(id) {
    return decode(
      db
        .prepare('SELECT data FROM ku_interview_requests WHERE tenant=? AND actor=? AND id=?')
        .get(tenant, actor, id),
    );
  }
  function saveReceipt(value) {
    db.prepare('INSERT OR REPLACE INTO ku_interview_requests VALUES (?,?,?,?,?,?)').run(
      tenant,
      actor,
      value.id,
      value.session_id,
      value.digest,
      JSON.stringify(value),
    );
  }
  function matchingReceipt(id, digest) {
    const previous = receipt(id);
    if (previous && previous.digest !== digest)
      fail(
        'IDEMPOTENCY_CONFLICT',
        'This request_id already belongs to different interview content',
      );
    return previous;
  }
  function turns(id, limit = 100) {
    return db
      .prepare(
        'SELECT data FROM ku_interview_turns WHERE tenant=? AND actor=? AND session_id=? ORDER BY sequence DESC LIMIT ?',
      )
      .all(tenant, actor, id, limit)
      .reverse()
      .map(decode);
  }
  function addTurn(session, { role, kind, text, question_id = null, ...extra }) {
    if (session.turn_count >= MAX_TURNS)
      fail('INTERVIEW_TURN_LIMIT', 'Start another interview to continue this bounded session');
    const value = {
      id: randomUUID(),
      sequence: session.turn_count + 1,
      role,
      kind,
      text,
      question_id,
      authority: role === 'user' ? 'unverified_conversation' : 'interview_guidance',
      created_at: timestamp(),
      ...extra,
    };
    db.prepare('INSERT INTO ku_interview_turns VALUES (?,?,?,?,?,?)').run(
      tenant,
      actor,
      session.id,
      value.id,
      value.sequence,
      JSON.stringify(value),
    );
    session.turn_count = value.sequence;
    return value;
  }
  function publicReceipt(value) {
    if (!value || value.kind !== 'reply') return null;
    return {
      request_id: value.id,
      delivery: value.delivery,
      job_id: value.result?.job_id ?? null,
      source_id: value.result?.source_id ?? null,
      source_revision: value.result?.source_revision ?? null,
      last_error_code: value.last_error_code ?? null,
    };
  }
  function view(session, includeMessages = true) {
    return {
      ...session,
      ...(includeMessages ? { messages: turns(session.id) } : {}),
      messages_truncated: session.turn_count > 100,
      pending_answer: publicReceipt(
        session.pending_request_id ? receipt(session.pending_request_id) : null,
      ),
      strategy: strategyFor(session.entity_key),
      readiness_is_snapshot: true,
    };
  }
  const getSession = ({ session_id }) => view(readSession(session_id));
  function listSessions({ entity, limit = 50, offset = 0 } = {}) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)
      fail('INVALID_INPUT', 'Interview list limit must be between 1 and 100');
    if (!Number.isSafeInteger(offset) || offset < 0)
      fail('INVALID_INPUT', 'Interview list offset must be nonnegative');
    const key = entity == null ? null : typeof entity === 'string' ? entity : entityKey(entity);
    const records = key
      ? db
          .prepare(
            'SELECT data FROM ku_interview_sessions WHERE tenant=? AND actor=? AND entity_key=? ORDER BY rowid DESC LIMIT ? OFFSET ?',
          )
          .all(tenant, actor, key, limit, offset)
      : db
          .prepare(
            'SELECT data FROM ku_interview_sessions WHERE tenant=? AND actor=? ORDER BY rowid DESC LIMIT ? OFFSET ?',
          )
          .all(tenant, actor, limit, offset);
    return records.map((row) => view(decode(row), false));
  }
  async function snapshot(entity, writable = true) {
    if (writable) guard();
    const resolved = await resolveEntity(entity);
    if (writable) guard();
    const target = normalizeEntity(resolved);
    if (entityKey(target) !== entityKey(entity))
      fail('ENTITY_MISMATCH', 'An interview cannot change its registered entity');
    const knowledge = await getKnowledge(target);
    if (writable) guard();
    if (knowledge?.entity && entityKey(knowledge.entity) !== entityKey(target))
      fail('ENTITY_MISMATCH', 'Knowledge belongs to a different entity');
    const assessment = await getQuestions(target);
    if (writable) guard();
    const questions = Array.isArray(assessment) ? assessment : assessment?.questions;
    if (!Array.isArray(questions) || questions.length > 5_000)
      fail('INVALID_QUESTIONS', 'Provide the complete bounded list of current questions');
    if (
      !Array.isArray(assessment) &&
      (assessment.has_more || (assessment.total_open ?? questions.length) > questions.length)
    )
      fail('INCOMPLETE_QUESTIONS', 'Interview planning requires all current questions');
    const ids = new Set();
    for (const question of questions) {
      requireText(question?.id, 'question.id', 200);
      requireText(question.field, 'question.field', 600);
      if (!question.field.startsWith('$source:')) fieldName(question.field, target);
      requireText(question.question, 'question.question', 4_000);
      if (question.entity_key && question.entity_key !== entityKey(target))
        fail('ENTITY_MISMATCH', 'A question belongs to a different entity');
      if (ids.has(question.id)) fail('INVALID_QUESTIONS', 'Question IDs must be unique');
      ids.add(question.id);
    }
    const learning = (await Promise.resolve(getMemory(target))) ?? {};
    if (writable) guard();
    if (learning.entity_key && learning.entity_key !== entityKey(target))
      fail('ENTITY_MISMATCH', 'Learning memory belongs to a different entity');
    const deferred = Math.max(
      Number(knowledge.summary?.deferred) || 0,
      array(knowledge.deferred).length,
      Number(assessment?.summary?.deferred) || 0,
    );
    const candidateFacts = array(knowledge.facts).filter(
      (fact) => fact.status === 'candidate' && !fact.stale,
    );
    if (
      array(knowledge.facts).some(
        (fact) => fact.entity_key && fact.entity_key !== entityKey(target),
      )
    )
      fail('ENTITY_MISMATCH', 'A knowledge fact belongs to a different entity');
    const pendingSources = Number(knowledge.summary?.pending_sources) || 0;
    return {
      entity: target,
      aliases: [...new Set([...array(resolved.aliases), ...array(learning.registered_aliases)])],
      knowledge,
      questions,
      learning,
      candidateFacts,
      readiness: {
        ready:
          knowledge.ready === true &&
          (Array.isArray(assessment) || assessment.ready !== false) &&
          questions.length === 0 &&
          deferred === 0 &&
          pendingSources === 0 &&
          candidateFacts.length === 0,
        open_questions: questions.length,
        deferred_fields: deferred,
        unverified_facts: candidateFacts.length,
        pending_sources: pendingSources,
      },
    };
  }
  function plan(session, context, strategy, { allowRepeat = false } = {}) {
    const next = structuredClone(session);
    next.readiness = context.readiness;
    next.review_required = { question_ids: [], fact_ids: [], fields: [] };
    next.paused_reason = null;
    next.active_job = null;
    next.pending_request_id = null;
    next.entity = context.entity;
    next.current_question = null;
    if (context.readiness.ready) {
      next.status = 'completed';
      next.last_answer = null;
      return { session: next };
    }
    const ranked = rankInterviewQuestions({
      ...context,
      strategy,
      goalFields: next.goal_fields,
    });
    next.readiness = {
      ...next.readiness,
      locally_deferred_questions: ranked.filter((question) => question.locally_deferred).length,
    };
    const answerCandidates = next.last_answer
      ? context.candidateFacts.filter((fact) =>
          array(fact.evidence).some((ref) => ref.source_id === next.last_answer.source_id),
        )
      : [];
    const unresolvedAnswer = next.last_answer
      ? ranked.find((question) => question.field === next.last_answer.field)
      : null;
    if (!unresolvedAnswer && !answerCandidates.length) next.last_answer = null;
    const eligible = ranked.filter((question) => {
      if (question.locally_deferred) return false;
      const asked = next.asked[question.signature];
      const alreadyCurrent = session.current_question?.signature === question.signature;
      return alreadyCurrent || allowRepeat || (asked?.count ?? 0) < MAX_ASKS;
    });
    const top = eligible[0];
    const candidateIds = new Set(answerCandidates.map((fact) => fact.id));
    if (answerCandidates.length || top?.reason === 'unconfirmed') {
      const reviewQuestions = ranked.filter(
        (question) =>
          question.reason === 'unconfirmed' ||
          array(question.candidate_ids).some((id) => candidateIds.has(id)),
      );
      next.status = 'waiting_review';
      next.review_required = {
        question_ids: reviewQuestions.map((question) => question.id),
        fact_ids: [
          ...new Set([
            ...candidateIds,
            ...reviewQuestions.flatMap((question) => array(question.candidate_ids)),
          ]),
        ],
        fields: [
          ...new Set([
            ...answerCandidates.map((fact) => fact.field),
            ...reviewQuestions.map((question) => question.field),
          ]),
        ],
      };
      return { session: next };
    }
    if (!top || next.turn_count >= MAX_TURNS - 2) {
      next.status = 'paused';
      next.paused_reason =
        next.turn_count >= MAX_TURNS - 2
          ? 'turn_limit'
          : ranked.some((question) => question.locally_deferred)
            ? 'questions_deferred'
            : ranked.length
              ? 'awaiting_new_material'
              : 'unresolved_knowledge';
      return { session: next };
    }
    const alreadyCurrent =
      session.status === 'waiting_answer' && session.current_question?.signature === top.signature;
    const count = (next.asked[top.signature]?.count ?? 0) + (alreadyCurrent ? 0 : 1);
    const lessHelpful = strategy.fields?.[top.field]?.wording === 'material_first';
    const followup =
      count > 1 ? '上一条补充尚未解决这个问题。请补充明确数值、单位、版本或可核对的原始资料。' : '';
    const materialHint =
      lessHelpful && array(top.requested_materials).length
        ? `也可以直接补充：${top.requested_materials.slice(0, 2).join('、')}。`
        : '';
    next.current_question = {
      id: top.id,
      field: top.field,
      reason: top.reason,
      question: [top.question, followup, materialHint].filter(Boolean).join('\n'),
      why: top.why ?? '',
      requested_materials: array(top.requested_materials),
      candidate_ids: array(top.candidate_ids),
      supporting_evidence: array(top.supporting_evidence),
      ...(top.source_id ? { source_id: top.source_id, source_revision: top.source_revision } : {}),
      signature: top.signature,
      selection_reason: top.selection_reason,
      blocked_by: top.blocked_by,
      attempt: count,
    };
    next.status = 'waiting_answer';
    next.asked[top.signature] = {
      question_id: top.id,
      field: top.field,
      count,
    };
    return { session: next, ask: alreadyCurrent ? null : next.current_question };
  }
  function applyPlan(current, planned, { force = false } = {}) {
    const next = planned.session;
    if (planned.ask)
      addTurn(next, {
        role: 'assistant',
        kind: 'question',
        text: planned.ask.question,
        question_id: planned.ask.id,
        signature: planned.ask.signature,
      });
    if (!force && same(current, next)) return current;
    next.evaluated_at = timestamp();
    return saveSession(next, current.version);
  }
  async function createSession({ entity, request_id = randomUUID(), goal_fields } = {}) {
    guard();
    const id = requireText(request_id, 'request_id', 200);
    const resolved = await resolveEntity(entity);
    guard();
    const target = normalizeEntity(resolved);
    let goals = goal_fields;
    if (goals != null) {
      if (!Array.isArray(goals) || goals.length > 32)
        fail('INVALID_INPUT', 'Use at most 32 goal_fields');
      goals = [...new Set(goals.map((field) => fieldName(field, target)))];
    }
    const digest = stableId('create', entityKey(target), goals ?? null);
    const previous = matchingReceipt(id, digest);
    if (previous) return getSession({ session_id: previous.session_id });
    const context = await snapshot(target);
    guard();
    return transaction(() => {
      const replay = matchingReceipt(id, digest);
      if (replay) return getSession({ session_id: replay.session_id });
      const strategy = strategyFor(entityKey(target));
      if (goals) {
        strategy.goal_fields = goals;
        saveStrategy(entityKey(target), strategy);
      }
      const session = {
        id: stableId('interview', tenant, actor, id),
        entity: target,
        entity_key: entityKey(target),
        actor_id: actor,
        version: 1,
        status: 'paused',
        goal_fields: goals ?? strategy.goal_fields,
        current_question: null,
        pending_request_id: null,
        active_job: null,
        last_answer: null,
        readiness: context.readiness,
        review_required: { question_ids: [], fact_ids: [], fields: [] },
        paused_reason: null,
        asked: {},
        turn_count: 0,
        created_at: timestamp(),
        updated_at: timestamp(),
        evaluated_at: timestamp(),
      };
      const planned = plan(session, context, strategy);
      if (planned.ask)
        addTurn(planned.session, {
          role: 'assistant',
          kind: 'question',
          text: planned.ask.question,
          question_id: planned.ask.id,
          signature: planned.ask.signature,
        });
      db.prepare('INSERT INTO ku_interview_sessions VALUES (?,?,?,?,?,?)').run(
        tenant,
        actor,
        session.id,
        session.entity_key,
        1,
        JSON.stringify(planned.session),
      );
      saveReceipt({ id, session_id: session.id, digest, kind: 'create' });
      return view(planned.session);
    });
  }
  async function deliver(outbox) {
    const current = receipt(outbox.id);
    if (current.delivery !== 'pending') return readSession(current.session_id);
    guard();
    let result;
    try {
      result = await ingestAnswer({
        entity: outbox.entity,
        text: outbox.text,
        request_id: outbox.ingest_request_id,
        question_id: outbox.question_id,
        session_id: outbox.session_id,
        ...(outbox.question_context
          ? { question_context: structuredClone(outbox.question_context) }
          : {}),
      });
      guard();
      requireText(result?.job?.id, 'ingestAnswer.job.id', 200);
      if (!JOB_PENDING.has(result.job.status) && !JOB_DONE.has(result.job.status))
        fail('INVALID_INGEST_RESULT', 'ingestAnswer must return a durable analysis job');
      requireText(result?.source?.source_id, 'ingestAnswer.source.source_id', 256);
    } catch (error) {
      // A lost lease must not persist even an error marker. The durable pending row is recoverable.
      guard();
      transaction(() => {
        const pending = receipt(outbox.id);
        if (pending.delivery === 'pending')
          saveReceipt({
            ...pending,
            last_error_code: /^[A-Z][A-Z0-9_]{0,100}$/.test(error.code ?? '')
              ? error.code
              : 'INTERVIEW_DELIVERY_FAILED',
          });
      });
      throw error;
    }
    return transaction(() => {
      const latest = receipt(outbox.id);
      const session = readSession(outbox.session_id);
      if (latest.delivery !== 'pending') return session;
      const delivered = {
        ...latest,
        delivery: 'delivered',
        delivered_at: timestamp(),
        last_error_code: null,
        result: {
          job_id: result.job.id,
          job_status: result.job.status,
          source_id: result.source.source_id,
          source_revision: String(result.source.revision ?? '1'),
        },
      };
      saveReceipt(delivered);
      const answerTurn = decode(
        db
          .prepare('SELECT data FROM ku_interview_turns WHERE tenant=? AND actor=? AND id=?')
          .get(tenant, actor, latest.turn_id),
      );
      if (answerTurn)
        db.prepare('UPDATE ku_interview_turns SET data=? WHERE tenant=? AND actor=? AND id=?').run(
          JSON.stringify({
            ...answerTurn,
            source_id: delivered.result.source_id,
            source_revision: delivered.result.source_revision,
            job_id: delivered.result.job_id,
          }),
          tenant,
          actor,
          latest.turn_id,
        );
      // A pause or another caller may have changed the session while ingestion was awaiting I/O.
      // Persist the delivery result, but never overwrite that newer session state.
      if (session.version !== outbox.reserved_version) return session;
      session.active_job = { id: result.job.id, status: result.job.status };
      session.last_answer.source_id = result.source.source_id;
      return saveSession(session, session.version);
    });
  }
  async function reply({ session_id, expected_version, question_id, text, request_id } = {}) {
    guard();
    const id = requireText(request_id, 'request_id', 200);
    requireText(text, 'text', 20_000);
    const answer = text;
    requireText(question_id, 'question_id', 200);
    requireText(session_id, 'session_id', 200);
    const digest = stableId('reply', session_id, question_id, answer);
    const previous = matchingReceipt(id, digest);
    if (previous) {
      const session = readSession(previous.session_id);
      if (previous.delivery === 'pending' && session.status !== 'paused') await deliver(previous);
      guard();
      return getSession({ session_id: previous.session_id });
    }
    const before = expect(session_id, expected_version);
    if (before.status !== 'waiting_answer' || before.current_question?.id !== question_id)
      fail('INTERVIEW_NOT_WAITING', 'Reply to the current interview question');
    const context = await snapshot(before.entity);
    guard();
    const currentQuestion = context.questions.find((question) => question.id === question_id);
    if (
      !currentQuestion ||
      interviewQuestionSignature(currentQuestion, context.knowledge) !==
        before.current_question.signature
    )
      fail(
        'INTERVIEW_QUESTION_STALE',
        'The evidence or question changed; advance the interview first',
      );
    const deferred = UNKNOWN_ANSWER.test(answer.replace(/\s+/g, ''));
    const outbox = transaction(() => {
      const replay = matchingReceipt(id, digest);
      if (replay) return replay;
      const session = expect(session_id, expected_version);
      const answerTurn = addTurn(session, {
        role: 'user',
        kind: deferred ? 'defer' : 'answer',
        text: answer,
        question_id,
        signature: currentQuestion.signature ?? before.current_question.signature,
        request_id: id,
      });
      session.last_answer = {
        field: currentQuestion.field,
        question_id,
        signature: before.current_question.signature,
        request_id: id,
        source_id: null,
      };
      session.current_question = null;
      session.pending_request_id = deferred ? null : id;
      session.status = deferred ? 'paused' : 'processing';
      session.paused_reason = deferred ? 'answer_deferred' : null;
      session.readiness = { ...context.readiness, ready: false };
      session.evaluated_at = timestamp();
      if (deferred) {
        const strategy = strategyFor(session.entity_key);
        strategy.fields[currentQuestion.field] = {
          ...strategy.fields[currentQuestion.field],
          deferred_signature: before.current_question.signature,
        };
        saveStrategy(session.entity_key, strategy);
        session.readiness.locally_deferred_questions =
          (session.readiness.locally_deferred_questions ?? 0) + 1;
      }
      const next = saveSession(session, session.version);
      const row = {
        id,
        digest,
        kind: 'reply',
        session_id,
        entity: session.entity,
        question_id,
        text: answer,
        turn_id: answerTurn.id,
        question_context: {
          id: before.current_question.id,
          field: before.current_question.field,
          question: before.current_question.question,
          why: before.current_question.why,
          requested_materials: [...before.current_question.requested_materials],
        },
        ingest_request_id: `interview:${stableId(tenant, actor, session_id, id)}`,
        delivery: deferred ? 'deferred' : 'pending',
        reserved_version: next.version,
        created_at: timestamp(),
      };
      saveReceipt(row);
      return row;
    });
    if (outbox.delivery === 'pending') await deliver(outbox);
    guard();
    return getSession({ session_id });
  }
  async function advance({ session_id, expected_version } = {}) {
    guard();
    let before = expect(session_id, expected_version);
    if (before.status === 'paused') return view(before);
    let version = expected_version;
    let pending = before.pending_request_id ? receipt(before.pending_request_id) : null;
    if (pending?.delivery === 'pending') {
      before = await deliver(pending);
      guard();
      version = before.version;
      if (before.status === 'paused') return view(before);
      pending = receipt(pending.id);
    }
    if (pending?.delivery === 'delivered') {
      const job = getJob
        ? await getJob(pending.result.job_id)
        : { id: pending.result.job_id, status: pending.result.job_status };
      guard();
      if (!job || job.id !== pending.result.job_id)
        fail(
          'INTERVIEW_JOB_NOT_FOUND',
          'The answer job is unavailable; its result cannot be assumed',
        );
      if (!JOB_PENDING.has(job.status) && !JOB_DONE.has(job.status))
        fail('INVALID_JOB_STATE', 'The answer job returned an unknown state');
      if (JOB_PENDING.has(job.status) || job.status !== 'succeeded') {
        return transaction(() => {
          const session = expect(session_id, version);
          const next = {
            ...session,
            active_job: { id: job.id, status: job.status },
            status: JOB_PENDING.has(job.status) ? 'processing' : 'paused',
            paused_reason: JOB_PENDING.has(job.status) ? null : `answer_job_${job.status}`,
            readiness: { ...session.readiness, ready: false },
          };
          if (same(session, next)) return view(session);
          return view(saveSession(next, session.version));
        });
      }
    }
    const context = await snapshot(before.entity);
    guard();
    return transaction(() => {
      const current = expect(session_id, version);
      if (pending?.result && current.last_answer)
        current.last_answer.source_id = pending.result.source_id;
      return view(applyPlan(current, plan(current, context, strategyFor(current.entity_key))));
    });
  }
  async function pause({ session_id, expected_version, reason = 'user_paused' } = {}) {
    guard();
    const note = requireText(reason, 'reason', 1_000);
    return transaction(() => {
      const session = expect(session_id, expected_version);
      if (session.status === 'paused' && session.paused_reason === note) return view(session);
      session.status = 'paused';
      session.paused_reason = note;
      session.current_question = null;
      addTurn(session, { role: 'user', kind: 'pause', text: note });
      return view(saveSession(session, session.version));
    });
  }
  async function resume({ session_id, expected_version } = {}) {
    guard();
    const before = expect(session_id, expected_version);
    if (before.status !== 'paused') return advance({ session_id, expected_version });
    const context = await snapshot(before.entity);
    guard();
    const resumed = transaction(() => {
      const session = expect(session_id, expected_version);
      const strategy = strategyFor(session.entity_key);
      if (session.last_answer?.field && session.paused_reason === 'answer_deferred') {
        const field = session.last_answer.field;
        if (strategy.fields[field]) delete strategy.fields[field].deferred_signature;
        saveStrategy(session.entity_key, strategy);
      }
      if (session.pending_request_id) {
        session.status = 'processing';
        session.paused_reason = null;
        return saveSession(session, session.version);
      }
      return applyPlan(session, plan(session, context, strategy, { allowRepeat: true }));
    });
    if (resumed.pending_request_id)
      return advance({ session_id, expected_version: resumed.version });
    return view(resumed);
  }
  async function feedback({ session_id, expected_version, field, outcome, reason = '' } = {}) {
    guard();
    if (!['prioritize', 'later', 'clear', 'helpful', 'not_helpful'].includes(outcome))
      fail('INVALID_INPUT', 'Choose a supported structured interview feedback outcome');
    if (typeof reason !== 'string' || reason.length > 1_000 || reason.includes('\0'))
      fail('INVALID_INPUT', 'Feedback reason must be at most 1000 characters');
    const before = expect(session_id, expected_version);
    const selectedField = requireText(field ?? before.current_question?.field, 'field', 600);
    if (!selectedField.startsWith('$source:')) fieldName(selectedField, before.entity);
    const context = await snapshot(before.entity);
    guard();
    const question = context.questions.find((row) => row.field === selectedField);
    if (!question && outcome !== 'clear')
      fail('QUESTION_NOT_OPEN', 'Feedback must refer to a current question field');
    return transaction(() => {
      const session = expect(session_id, expected_version);
      const strategy = strategyFor(session.entity_key);
      const preference = { ...(strategy.fields[selectedField] ?? {}) };
      if (outcome === 'clear') delete strategy.fields[selectedField];
      else {
        if (outcome === 'prioritize') {
          preference.weight = 400;
          delete preference.deferred_signature;
        }
        if (outcome === 'later')
          preference.deferred_signature = interviewQuestionSignature(question, context.knowledge);
        if (outcome === 'helpful') preference.weight = Math.min(200, (preference.weight ?? 0) + 25);
        if (outcome === 'not_helpful') {
          preference.wording = 'material_first';
        }
        strategy.fields[selectedField] = preference;
      }
      strategy.feedback = [
        ...array(strategy.feedback).slice(-29),
        { field: selectedField, outcome, reason, session_id, created_at: timestamp() },
      ];
      saveStrategy(session.entity_key, strategy);
      addTurn(session, {
        role: 'user',
        kind: 'feedback',
        text: reason || outcome,
        field: selectedField,
      });
      if (session.status === 'processing' || session.status === 'paused')
        return view(saveSession(session, session.version));
      return view(applyPlan(session, plan(session, context, strategy), { force: true }));
    });
  }
  async function learningMemory({ session_id } = {}) {
    const session = readSession(session_id);
    const context = await snapshot(session.entity, false);
    return buildInterviewMemory({
      ...context,
      history: turns(session_id, MAX_TURNS),
      strategy: strategyFor(session.entity_key),
    });
  }
  return {
    createSession,
    getSession,
    listSessions,
    advance,
    reply,
    pause,
    resume,
    feedback,
    learningMemory,
    close() {
      if (!closed) db.close();
      closed = true;
    },
  };
}
