import { entityKey, stableId } from '../agent/contracts.mjs';

/** Recomputed from current state; no model-generated job or credential is executable. */
export function buildLearningPlan({ classifications, entities, questionsFor, library }) {
  const items = [];
  if (library?.status && !['ready', 'not_configured'].includes(library.status))
    items.push({
      id: 'library-access',
      kind: 'connect',
      priority: 110,
      title: '恢复资料库同步',
      reason: '最近一次同步未完成，相关资料不能被当作已验证的当前知识。',
    });
  for (const row of classifications.filter((item) => item.status === 'pending'))
    items.push({
      id: `classify:${row.id}`,
      kind: 'classify',
      priority: 100,
      title: `确认「${row.filename}」的归属`,
      reason: row.reason,
      source_id: row.source_id,
      revision: row.revision,
      classification_id: row.id,
    });
  for (const entity of entities) {
    const gaps = questionsFor(entity);
    for (const question of gaps.questions)
      items.push({
        id: stableId(entityKey(entity), question.id),
        entity,
        kind: question.reason === 'processor_or_material' ? 'source' : 'question',
        priority: question.reason === 'conflict' ? 105 : question.priority,
        title: question.question,
        reason: question.why,
        question_id: question.id,
        ...(question.source_id ? { source_id: question.source_id } : {}),
        requested_materials: question.requested_materials,
      });
  }
  return {
    version: '1',
    created_at: new Date().toISOString(),
    items: items.sort((a, b) => b.priority - a.priority || a.id.localeCompare(b.id)),
  };
}
