import { entityKey, stableId } from '../agent/contracts.mjs';

const text = (value, max = 2_000) => String(value ?? '').slice(0, max);
const rows = (value) => (Array.isArray(value) ? value : []);
const normalizedValue = (value) => text(value, 20_000).trim().replace(/\s+/g, ' ');
const libraryEvidence = (row) =>
  String(row?.source_id ?? '').startsWith('library:') ||
  rows(row?.evidence).some((ref) => String(ref?.source_id ?? '').startsWith('library:'));
const blockedEvidence = (row, knowledge) =>
  row?.stale || (libraryEvidence(row) && knowledge.freshness?.status !== 'ready');

function currentCorrection(row, knowledge, key) {
  if (blockedEvidence(row, knowledge)) return false;
  const references = [row.fact_id, row.previous_fact_id].filter(Boolean);
  const values = [row.previous_value, row.corrected_value]
    .filter((value) => value != null)
    .map(normalizedValue);
  // Core correction examples omit provenance IDs. Match both sides against scoped history,
  // including superseded facts, so an expired original source cannot keep teaching its correction.
  return !rows(knowledge.facts).some(
    (fact) =>
      (!key || !fact.entity_key || fact.entity_key === key) &&
      blockedEvidence(fact, knowledge) &&
      (references.includes(fact.id) ||
        (fact.field === row.field && values.includes(normalizedValue(fact.value)))),
  );
}
const identityFields = new Set(['company.display_name', 'product.model', 'product.name']);
const defaultPrerequisites = {
  'company.business_scope': ['company.display_name'],
  'product.name': ['product.model'],
  'product.material': ['product.model'],
  'product.specifications': ['product.model'],
  'product.moq': ['product.model', 'product.specifications'],
  'product.lead_time': ['product.model', 'product.specifications'],
};

/** Changes in current evidence invalidate a previously answered or deferred question. */
export function interviewQuestionSignature(question, knowledge) {
  const facts = rows(knowledge.facts)
    .filter((fact) => fact.field === question.field)
    .map((fact) => ({
      id: fact.id,
      status: fact.status,
      stale: Boolean(fact.stale),
      value: fact.value,
      evidence: rows(fact.evidence).map((ref) => [ref.source_id, ref.source_revision, ref.sha256]),
    }))
    .sort((a, b) => String(a.id).localeCompare(String(b.id)));
  const source = rows(knowledge.sources).find(
    (item) =>
      item.source_id === question.source_id &&
      String(item.revision) === String(question.source_revision),
  );
  return stableId(
    question.id,
    question.field,
    question.reason,
    question.question,
    [...rows(question.candidate_ids)].sort(),
    question.source_id ?? null,
    question.source_revision ?? null,
    source ? [source.active, source.lifecycle, source.sha256] : null,
    facts,
  );
}

/** Only structured preferences affect selection; conversation text never changes authority. */
export function rankInterviewQuestions({
  questions,
  knowledge,
  learning = {},
  strategy = {},
  goalFields = [],
}) {
  const open = new Set(questions.map((question) => question.field));
  const key = learning.entity_key ?? (knowledge.entity ? entityKey(knowledge.entity) : null);
  const corrected = new Set(
    rows(learning.correction_examples)
      .filter((item) => currentCorrection(item, knowledge, key))
      .map((item) => item.field),
  );
  const goals = new Set(goalFields);
  const prerequisiteFields = new Set(
    questions.flatMap((question) => [
      ...rows(question.prerequisites),
      ...(defaultPrerequisites[question.field] ?? []),
    ]),
  );
  return questions
    .map((question) => {
      const signature = interviewQuestionSignature(question, knowledge);
      const preference = strategy.fields?.[question.field] ?? {};
      const dependencies = [
        ...new Set([
          ...rows(question.prerequisites),
          ...(defaultPrerequisites[question.field] ?? []),
        ]),
      ].filter((field) => open.has(field));
      let tier = 3;
      let selectionReason = '按当前知识缺口和所需资料推进。';
      if (question.reason === 'conflict') {
        tier = 10;
        selectionReason = '先处理互相矛盾的记录，防止后续问题沿用错误前提。';
      } else if (question.reason === 'source_unavailable') {
        tier = 9;
        selectionReason = '先恢复失效来源，相关历史知识目前不能作为可靠依据。';
      } else if (identityFields.has(question.field)) {
        tier = 8;
        selectionReason = '先明确企业或产品身份，避免不同对象的资料混用。';
      } else if (prerequisiteFields.has(question.field)) {
        tier = 7;
        selectionReason = '这项信息是后续问题的前提。';
      } else if (question.reason === 'processor_or_material') {
        tier = 6;
        selectionReason = '原始资料仍未读全，需要可读取的材料或处理服务。';
      } else if (['uncertain', 'evidence_missing'].includes(question.reason)) {
        tier = 5;
        selectionReason = '先补充当前信息的含义、适用条件或可核对的来源。';
      } else if (question.reason === 'unconfirmed') {
        tier = 4;
        selectionReason = '已有候选内容，需要明确审核后才能复用。';
      }
      const priority = Number.isFinite(question.priority)
        ? Math.max(-100, Math.min(100, question.priority))
        : 0;
      const preferenceWeight = Math.max(-200, Math.min(400, preference.weight ?? 0));
      return {
        ...question,
        signature,
        selection_reason: selectionReason,
        blocked_by: dependencies,
        locally_deferred: preference.deferred_signature === signature,
        score:
          tier * 10_000 +
          priority +
          preferenceWeight +
          (goals.has(question.field) ? 250 : 0) +
          (corrected.has(question.field) ? 150 : 0) -
          dependencies.length * 500,
      };
    })
    .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
}

/** A read-only view: reviewed knowledge, aliases, raw conversation, and strategy stay distinct. */
export function buildInterviewMemory({
  entity,
  knowledge,
  learning = {},
  aliases = [],
  history = [],
  strategy = {},
}) {
  const key = entityKey(entity);
  const scoped = (row) => row && (!row.entity_key || row.entity_key === key) && !row.stale;
  const active = rows(knowledge.facts).filter(
    (fact) => scoped(fact) && ['confirmed', 'candidate'].includes(fact.status),
  );
  const values = new Map();
  for (const fact of active) {
    if (!values.has(fact.field)) values.set(fact.field, new Set());
    values.get(fact.field).add(normalizedValue(fact.value));
  }
  const disputed = new Set(
    [...values].filter(([, fieldValues]) => fieldValues.size > 1).map(([field]) => field),
  );
  const facts = active.filter(
    (fact) =>
      fact.status === 'confirmed' && !disputed.has(fact.field) && !blockedEvidence(fact, knowledge),
  );
  const scopedLearning = learning.entity_key && learning.entity_key !== key ? {} : learning;
  const corrections = rows(scopedLearning.correction_examples).filter(
    (row) => scoped(row) && !disputed.has(row.field) && currentCorrection(row, knowledge, key),
  );
  return {
    version: '1',
    entity_key: key,
    freshness_status: knowledge.freshness?.status ?? null,
    confirmed: {
      authority: 'reviewed_current_sources',
      writable: false,
      facts: facts.slice(0, 40).map((fact) => ({
        id: fact.id,
        field: fact.field,
        value: text(fact.value),
        evidence: rows(fact.evidence).slice(0, 2),
      })),
      truncated: facts.length > 40,
    },
    corrections: {
      authority: 'explicit_reviewer_corrections',
      writable: false,
      examples: corrections.slice(-20).map((row) => ({
        field: row.field,
        previous_value: row.previous_value == null ? null : text(row.previous_value),
        corrected_value: text(row.corrected_value),
        reason: text(row.reason, 1_000),
      })),
      truncated: corrections.length > 20,
    },
    aliases: {
      authority: 'explicit_entity_registry',
      writable: false,
      values: rows(aliases)
        .filter((value) => typeof value === 'string')
        .slice(0, 30),
    },
    interview: {
      authority: 'unverified_conversation',
      confirms_facts: false,
      turns: history.slice(-30).map((turn) => ({
        id: turn.id,
        role: turn.role,
        kind: turn.kind,
        text: text(turn.text, 4_000),
        question_id: turn.question_id ?? null,
        source_id: turn.source_id ?? null,
        created_at: turn.created_at,
      })),
      truncated: history.length > 30,
    },
    strategy: {
      authority: 'actor_preferences',
      confirms_facts: false,
      goal_fields: [...rows(strategy.goal_fields)],
      fields: structuredClone(strategy.fields ?? {}),
      feedback: rows(strategy.feedback).slice(-30),
    },
    disputed_fields: [...disputed].sort(),
  };
}
