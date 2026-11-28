import test from 'node:test';
import assert from 'node:assert/strict';
import { assessGaps } from '../agent/goals.mjs';
import {
  DEFAULT_KNOWLEDGE_PROFILES,
  KNOWLEDGE_PROFILES,
  getKnowledgeProfile,
  listKnowledgeProfiles,
  requirementsForProfile,
} from './taxonomy.mjs';

test('every knowledge profile produces valid scoped, actionable core requirements', () => {
  for (const profile of listKnowledgeProfiles()) {
    const entity = { type: profile.entity_type, id: 'sample', label: 'Sample' };
    const requirements = requirementsForProfile({ entity, profileId: profile.id });
    const gaps = assessGaps({ entity, facts: [], requirements });
    assert.equal(gaps.summary.required, requirements.length);
    assert.equal(gaps.summary.missing, requirements.length);
    assert.ok(
      requirements.every((item) => item.question && item.why && item.requested_materials.length),
    );
    assert.ok(requirements.every((item) => item.field.startsWith(`${entity.type}.`)));
    assert.equal(new Set(requirements.map((item) => item.field)).size, requirements.length);
  }
});

test('company and product goals expand their baseline without mixing entity types', () => {
  assert.equal(listKnowledgeProfiles({ type: 'company' }).length, 2);
  assert.equal(listKnowledgeProfiles({ type: 'product' }).length, 3);
  for (const type of ['company', 'product']) {
    const entity = { type, id: 'sample' };
    const base = requirementsForProfile({ entity });
    assert.deepEqual(base, getKnowledgeProfile(DEFAULT_KNOWLEDGE_PROFILES[type]).requirements);
    for (const profile of listKnowledgeProfiles({ type }))
      for (const field of base.map((item) => item.field))
        assert.ok(profile.requirements.some((item) => item.field === field));
  }
  assert.ok(
    getKnowledgeProfile('company.manufacturing').requirements.some(
      (item) => item.field === 'company.production_capacity',
    ),
  );
  assert.ok(
    getKnowledgeProfile('product.commercial').requirements.some(
      (item) => item.field === 'product.price_terms',
    ),
  );
  assert.ok(
    getKnowledgeProfile('product.application').requirements.some(
      (item) => item.field === 'product.operating_conditions',
    ),
  );
});

test('certification goals request documentary scope and do not imply validity', () => {
  for (const profile of listKnowledgeProfiles()) {
    for (const field of profile.requirements.filter((item) =>
      item.field.endsWith('.certification'),
    )) {
      assert.equal(field.evidence_required, true);
      assert.match(field.question, /范围/);
      assert.match(field.question, /有效期/);
      assert.match(field.why, /不自动|不能自动/);
    }
  }
});

test('manufacturing goals separately collect explicit product manufacturing and supply scopes', () => {
  const profile = getKnowledgeProfile('company.manufacturing');
  const manufactured = profile.requirements.find(
    (field) => field.field === 'company.manufactured_products',
  );
  const supplied = profile.requirements.find(
    (field) => field.field === 'company.supplied_products',
  );
  assert.ok(manufactured && supplied);
  for (const goal of [manufactured, supplied]) {
    assert.match(goal.question, /型号或产品编号/);
    assert.match(goal.question, /适用版本/);
    assert.ok(goal.requested_materials.length > 0);
  }
  assert.match(manufactured.question, /外协、外购/);
  assert.match(manufactured.why, /不能.*推断/);
  assert.match(supplied.question, /自制、外购、代理或贸易/);
  assert.match(supplied.why, /分别确认/);
});

test('callers cannot mutate future profile requirements or exported definitions', () => {
  const profiles = listKnowledgeProfiles();
  profiles[0].requirements[0].requested_materials.push('Injected');
  profiles[0].label = 'Changed';
  const fresh = getKnowledgeProfile('company.overview');
  assert.equal(fresh.label, '企业概况');
  assert.ok(!fresh.requirements[0].requested_materials.includes('Injected'));
  assert.throws(
    () => KNOWLEDGE_PROFILES[0].requirements[0].requested_materials.push('Injected'),
    TypeError,
  );
});

test('unknown or incompatible profile selection fails explicitly', () => {
  assert.throws(() => getKnowledgeProfile('unknown'), { code: 'PROFILE_NOT_FOUND' });
  assert.throws(() => listKnowledgeProfiles({ type: 'facility' }), { code: 'INVALID_ENTITY' });
  assert.throws(
    () =>
      requirementsForProfile({
        entity: { type: 'product', id: 'A1' },
        profileId: 'company.manufacturing',
      }),
    { code: 'PROFILE_ENTITY_MISMATCH' },
  );
  assert.throws(() => requirementsForProfile({ entity: { type: 'facility', id: 'x' } }), {
    code: 'INVALID_ENTITY',
  });
});
