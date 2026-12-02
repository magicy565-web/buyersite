import test from 'node:test';
import assert from 'node:assert/strict';
import { planPages, supportedPageComponents } from './layout-planner.mjs';

test('plans distinct luxury and SaaS home page compositions', () => {
  const luxury = planPages({ siteName: 'Studio North', siteType: 'luxury' });
  const saas = planPages({ siteName: 'Northstar', siteType: 'saas' });
  assert.equal(luxury.length, 4);
  assert.equal(luxury[0].path, '/');
  assert.notDeepEqual(luxury[0].sections.map((x) => x.component), saas[0].sections.map((x) => x.component));
});

test('keeps all generated components within the trusted allowlist', () => {
  const pages = planPages({ siteName: 'Fieldwork', siteType: 'creative' });
  for (const page of pages) for (const section of page.sections) assert.ok(supportedPageComponents.includes(section.component));
});

test('rejects unknown site types and duplicate routes', () => {
  assert.throws(() => planPages({ siteName: 'x', siteType: 'random' }), /INVALID_PAGE_PLAN/);
  assert.throws(() => planPages({ siteName: 'x', pages: [{ name: 'Work', purpose: 'A' }, { name: 'Work', purpose: 'B' }] }), /duplicate path/);
});
