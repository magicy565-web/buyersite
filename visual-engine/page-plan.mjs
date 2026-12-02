import { assertComponentPlan } from './component-registry.mjs';

const fail = (message) => { throw new TypeError('INVALID_PAGE_PLAN: ' + message); };
const safePath = (value) => typeof value === 'string' && value.startsWith('/') && value.endsWith('/') &&
  !value.includes('..') && !value.includes('\\') && !value.includes('?') && !value.includes('#') &&
  /^\/(?:[a-z0-9-]+\/)*$/.test(value);

export function validatePagePlan(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail('object required');
  if (!Array.isArray(input.pages) || input.pages.length < 1 || input.pages.length > 40) fail('pages');
  const paths = new Set();
  const ids = new Set();
  const pages = input.pages.map((page) => {
    if (!page || typeof page !== 'object' || Array.isArray(page)) fail('page object');
    if (typeof page.id !== 'string' || !/^[a-z][a-z0-9-]{1,48}$/.test(page.id) || ids.has(page.id)) fail('page id');
    if (!safePath(page.path) || paths.has(page.path)) fail('page path');
    if (typeof page.title !== 'string' || !page.title.trim() || page.title.length > 100) fail('page title');
    if (typeof page.purpose !== 'string' || page.purpose.length > 300) fail('page purpose');
    ids.add(page.id);
    paths.add(page.path);
    return {
      id: page.id,
      path: page.path,
      title: page.title.trim(),
      purpose: page.purpose.trim(),
      sections: assertComponentPlan(page.sections),
    };
  });
  if (!paths.has('/')) fail('homepage required');
  return { version: '1.0.0', pages };
}
