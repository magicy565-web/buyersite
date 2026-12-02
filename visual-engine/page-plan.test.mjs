import test from 'node:test';
import assert from 'node:assert/strict';
import { validatePagePlan } from './page-plan.mjs';

const pagePlan = { pages: [
  { id: 'home', path: '/', title: 'Home', purpose: 'Introduce the brand.', sections: [{ component: 'hero-split', content: { heading: 'Hello' } }] },
  { id: 'about', path: '/about/', title: 'About', purpose: 'Tell the story.', sections: [{ component: 'intro-statement', content: { heading: 'Our story' } }] }
] };

test('accepts a safe plan with a homepage and known sections', () => {
  const result = validatePagePlan(pagePlan);
  assert.equal(result.pages.length, 2);
  assert.equal(result.pages[0].sections[0].definition.component, 'HeroSplit');
});

test('rejects traversal paths, duplicate paths and unknown sections', () => {
  assert.throws(() => validatePagePlan({ pages: [{ ...pagePlan.pages[0], path: '/../secret/' }] }), /page path/);
  assert.throws(() => validatePagePlan({ pages: [pagePlan.pages[0], { ...pagePlan.pages[1], path: '/' }] }), /page path/);
  assert.throws(() => validatePagePlan({ pages: [{ ...pagePlan.pages[0], sections: [{ component: 'raw-html', content: {} }] }] }), /UNKNOWN_COMPONENT/);
});
