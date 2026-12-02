import test from 'node:test';
import assert from 'node:assert/strict';
import { assertComponentPlan, componentIds, getComponentDefinition } from './component-registry.mjs';

test('registry exposes only trusted known components', () => {
  assert.ok(componentIds.includes('hero-split'));
  assert.equal(getComponentDefinition('hero-split').category, 'hero');
  assert.throws(() => getComponentDefinition('script'), /UNKNOWN_COMPONENT/);
});

test('validates section structure and bounds model-supplied content', () => {
  const plan = assertComponentPlan([{ component: 'hero-split', variant: 'lead', content: { heading: 'Hello', body: 'Welcome' } }]);
  assert.equal(plan[0].definition.component, 'HeroSplit');
  assert.throws(() => assertComponentPlan([{ component: 'custom-html', content: {} }]), /UNKNOWN_COMPONENT/);
  assert.throws(() => assertComponentPlan([{ component: 'hero-split', variant: 'x;body', content: {} }]), /INVALID_COMPONENT_VARIANT/);
  assert.throws(() => assertComponentPlan([{ component: 'hero-split', content: { text: 'x'.repeat(13000) } }]), /COMPONENT_CONTENT_TOO_LARGE/);
});
