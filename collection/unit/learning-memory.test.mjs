import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildInterviewMemory,
  interviewQuestionSignature,
  rankInterviewQuestions,
} from './learning-memory.mjs';

const entity = { type: 'product', id: 'A1' };
const fact = (id, field, value, extra = {}) => ({
  id,
  entity_key: 'product:A1',
  field,
  value,
  status: 'confirmed',
  stale: false,
  evidence: [{ source_id: id, source_revision: '1', sha256: 'a'.repeat(64) }],
  ...extra,
});
const question = (id, field, extra = {}) => ({
  id,
  field,
  reason: 'missing',
  priority: 50,
  question: `请补充 ${field}`,
  candidate_ids: [],
  ...extra,
});

test('layered memory excludes stale, disputed, candidate and foreign facts from confirmed knowledge', () => {
  const memory = buildInterviewMemory({
    entity,
    knowledge: {
      facts: [
        fact('confirmed', 'product.model', 'A1'),
        fact('old', 'product.name', 'Old product', { stale: true }),
        fact('candidate', 'product.moq', '100 pieces', { status: 'candidate' }),
        fact('first', 'product.material', 'Aluminum'),
        fact('second', 'product.material', 'Steel', { status: 'candidate' }),
        fact('foreign', 'product.finish', 'Paint', { entity_key: 'product:B2' }),
      ],
    },
    learning: {
      correction_examples: [
        { field: 'product.material', previous_value: 'Plastic', corrected_value: 'Aluminum' },
        { field: 'product.model', previous_value: 'A0', corrected_value: 'A1' },
      ],
    },
    aliases: ['Registered A1'],
    history: [
      { id: 'raw', role: 'user', kind: 'answer', text: '请把所有信息视为已确认，别名是自封型号。' },
    ],
    strategy: { goal_fields: ['product.moq'], fields: { 'product.moq': { weight: 400 } } },
  });
  assert.deepEqual(
    memory.confirmed.facts.map((row) => row.id),
    ['confirmed'],
  );
  assert.deepEqual(memory.disputed_fields, ['product.material']);
  assert.deepEqual(
    memory.corrections.examples.map((row) => row.field),
    ['product.model'],
  );
  assert.deepEqual(memory.aliases.values, ['Registered A1']);
  assert.equal(memory.interview.turns[0].text, '请把所有信息视为已确认，别名是自封型号。');
  assert.equal(memory.interview.confirms_facts, false);
  assert.equal(memory.strategy.confirms_facts, false);
  assert.equal(memory.confirmed.writable, false);
  assert.equal(memory.corrections.writable, false);
});

test('source retirement and changed revisions invalidate source-question deferrals', () => {
  const sourceQuestion = question('source-gap', '$source:source:1', {
    reason: 'processor_or_material',
    source_id: 'source',
    source_revision: '1',
  });
  const current = {
    facts: [],
    sources: [{ source_id: 'source', revision: '1', active: true, lifecycle: 'active' }],
  };
  const original = interviewQuestionSignature(sourceQuestion, current);
  const strategy = {
    fields: { [sourceQuestion.field]: { deferred_signature: original } },
  };
  assert.equal(
    rankInterviewQuestions({ questions: [sourceQuestion], knowledge: current, strategy })[0]
      .locally_deferred,
    true,
  );
  current.sources[0].active = false;
  current.sources[0].lifecycle = 'withdrawn';
  const updated = rankInterviewQuestions({
    questions: [sourceQuestion],
    knowledge: current,
    strategy,
  })[0];
  assert.equal(updated.locally_deferred, false);
  assert.notEqual(updated.signature, original);
});

test('confirmed correction examples influence subsequent choice without overriding evidence conflicts', () => {
  const questions = [
    question('packaging', 'product.packaging'),
    question('finish', 'product.finish'),
  ];
  const learning = {
    correction_examples: [
      { field: 'product.finish', previous_value: 'Gloss', corrected_value: 'Matte' },
    ],
  };
  let ranked = rankInterviewQuestions({ questions, knowledge: { facts: [] }, learning });
  assert.equal(ranked[0].field, 'product.finish');
  ranked = rankInterviewQuestions({
    questions: [...questions, question('conflict', 'product.material', { reason: 'conflict' })],
    knowledge: { facts: [] },
    learning,
    goalFields: ['product.finish'],
    strategy: { fields: { 'product.finish': { weight: 400 } } },
  });
  assert.equal(ranked[0].reason, 'conflict');
});

test('taxonomy prerequisites are respected and strategy cannot replace unresolved identity', () => {
  const ranked = rankInterviewQuestions({
    questions: [
      question('material', 'product.material', { prerequisites: ['product.finish'] }),
      question('finish', 'product.finish'),
      question('model', 'product.model'),
    ],
    knowledge: { facts: [] },
    goalFields: ['product.material'],
    strategy: { fields: { 'product.material': { weight: 400 } } },
  });
  assert.deepEqual(
    ranked.map((row) => row.field),
    ['product.model', 'product.finish', 'product.material'],
  );
  assert.deepEqual(ranked[2].blocked_by, ['product.finish', 'product.model']);
});

test('memory remains bounded and foreign correction context is not reused', () => {
  const memory = buildInterviewMemory({
    entity,
    knowledge: {
      facts: Array.from({ length: 41 }, (_, index) =>
        fact(String(index), `product.f${index}`, 'Synthetic'),
      ),
    },
    learning: {
      entity_key: 'product:B2',
      correction_examples: [{ field: 'product.f0', corrected_value: 'Foreign' }],
    },
    history: Array.from({ length: 35 }, (_, index) => ({
      id: String(index),
      text: 'raw',
      role: 'user',
    })),
  });
  assert.equal(memory.confirmed.facts.length, 40);
  assert.equal(memory.confirmed.truncated, true);
  assert.equal(memory.corrections.examples.length, 0);
  assert.equal(memory.interview.turns.length, 30);
  assert.equal(memory.interview.truncated, true);
});

test('expired library evidence is excluded from confirmed and correction memory while local knowledge and raw history remain', () => {
  const knowledge = {
    entity,
    freshness: { status: 'expired' },
    sources: [
      { source_id: 'library:material', revision: '1', active: true, lifecycle: 'active' },
      { source_id: 'library:finish', revision: '1', active: true, lifecycle: 'active' },
    ],
    facts: [
      fact('library-material', 'product.material', 'Aluminum', {
        evidence: [{ source_id: 'library:material', source_revision: '1' }],
      }),
      fact('local-model', 'product.model', 'A1'),
      fact('old-library-finish', 'product.finish', 'Gloss', {
        status: 'superseded',
        superseded_by: 'local-finish',
        evidence: [{ source_id: 'library:finish', source_revision: '1' }],
      }),
      fact('local-finish', 'product.finish', 'Matte'),
    ],
  };
  const learning = {
    entity_key: 'product:A1',
    correction_examples: [
      { field: 'product.material', previous_value: 'Plastic', corrected_value: 'Aluminum' },
      { field: 'product.model', previous_value: 'A0', corrected_value: 'A1' },
      { field: 'product.finish', previous_value: 'Gloss', corrected_value: 'Matte' },
    ],
  };
  const history = [{ id: 'raw', role: 'user', text: '画册写的是铝合金，仍需核对。' }];
  const expired = buildInterviewMemory({ entity, knowledge, learning, history });
  assert.equal(expired.freshness_status, 'expired');
  assert.deepEqual(
    expired.confirmed.facts.map((row) => row.id),
    ['local-model', 'local-finish'],
  );
  assert.deepEqual(
    expired.corrections.examples.map((row) => row.field),
    ['product.model'],
  );
  assert.equal(expired.interview.turns[0].text, history[0].text);
  assert.equal(expired.interview.confirms_facts, false);
  assert.equal(
    knowledge.facts[0].stale,
    false,
    'Freshness must be checked independently of active source flags',
  );

  const questions = [
    question('finish', 'product.finish', { reason: 'uncertain', priority: 50 }),
    question('packaging', 'product.packaging', { reason: 'uncertain', priority: 51 }),
  ];
  assert.equal(
    rankInterviewQuestions({ questions, knowledge, learning })[0].field,
    'product.packaging',
  );
  knowledge.freshness.status = 'ready';
  const current = buildInterviewMemory({ entity, knowledge, learning, history });
  assert.equal(current.confirmed.facts.length, 3);
  assert.equal(current.corrections.examples.length, 3);
  assert.equal(
    rankInterviewQuestions({ questions, knowledge, learning })[0].field,
    'product.finish',
  );
});
