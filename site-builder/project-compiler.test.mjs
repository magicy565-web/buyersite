import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compileWebsiteProject, validateWebsiteProject } from './project-compiler.mjs';

const project = () => ({
  version: '1.0.0',
  id: 'northstar-studio',
  name: 'Northstar Studio',
  brief: { business: 'Architecture practice', audience: 'Design-conscious homeowners', goals: ['Show selected projects'] },
  designSystem: {
    version: '1.0.0',
    identity: { name: 'Northstar Studio', industry: 'Architecture', audience: 'Homeowners', artDirection: 'Quiet architectural editorial with tactile imagery and confident typography.' },
    tokens: {
      colors: { canvas: '#f5f2ec', ink: '#1e2524', brand: '#315a50', accent: '#c36d4b', muted: '#777b75' },
      spacing: { xs: '0.25rem', sm: '0.5rem', md: '1rem', lg: '2rem' },
      radii: { sm: '0.25rem', md: '0.75rem', lg: '1.5rem' },
      shadows: { soft: '0px 8px 24px rgba(0,0,0,.08)', raised: '0px 20px 60px rgba(0,0,0,.12)' },
      borders: { subtle: '1px solid #ddd8cf', strong: '2px solid #1e2524' }
    },
    type: { display: 'DM Serif Display', heading: 'DM Sans', body: 'Georgia', label: 'Arial', scale: ['0.75rem', '0.875rem', '1rem', '1.25rem', '1.75rem'] },
    layout: { maxWidth: '88rem', grid: 'asymmetric', breakpoints: { mobile: 390, tablet: 768, desktop: 1200 }, pageRhythm: 'Editorial rhythm with generous image sections.' },
    components: ['hero-split', 'image-grid', 'testimonial', 'contact-panel'],
    motion: { principle: 'Subtle transitions.', reducedMotion: true }
  },
  pages: [
    { id: 'home', path: '/', title: 'Home', purpose: 'Introduce the practice.', sections: [{ component: 'hero-split', variant: 'lead', content: { heading: 'Architecture with a point of view.', body: 'Spaces shaped around people.', ctaLabel: 'View selected work', ctaHref: '/work/' } }] },
    { id: 'work', path: '/work/', title: 'Selected Work', purpose: 'Show completed projects.', sections: [{ component: 'project-grid', content: { heading: 'Selected work', items: [{ title: 'House by the coast', body: 'A calm retreat.' }] } }] }
  ]
});

test('normalizes a generic website project and creates a source fingerprint', () => {
  const result = validateWebsiteProject(project());
  assert.match(result.sourceFingerprint, /^[a-f0-9]{64}$/);
  assert.equal(result.pages[1].path, '/work/');
});

test('rejects executable component names and unsafe asset URLs', () => {
  const unsafeComponent = project();
  unsafeComponent.pages[0].sections[0].component = 'raw-html';
  assert.throws(() => validateWebsiteProject(unsafeComponent), /UNKNOWN_COMPONENT/);
  const unsafeAsset = project();
  unsafeAsset.pages[0].sections[0].content.image = 'javascript:alert(1)';
  assert.throws(() => validateWebsiteProject(unsafeAsset), /must be HTTPS/);
});

test('checks section links, nested footer links and configured form actions', () => {
  const input = project();
  const sections = input.pages[0].sections;
  sections.push({ component: 'footer-columns', content: {
    items: [{ title: 'Studio', links: [{ title: 'Work', href: '/work/#projects' }] }],
  } });
  sections.push({ component: 'contact-form', content: { anchor: 'contact', formAction: 'https://example.org/contact' } });
  assert.doesNotThrow(() => validateWebsiteProject(input));
  sections[1].content.items[0].links[0].href = '//example.org/';
  assert.throws(() => validateWebsiteProject(input), /: href/);
  sections[1].content.items[0].links[0].href = '/work/';
  sections[2].content.formAction = '/contact/';
  assert.throws(() => validateWebsiteProject(input), /formAction must be HTTPS/);
  sections[2].content.formAction = 'https://example.org/contact';
  sections[0].content.anchor = 'contact';
  assert.throws(() => validateWebsiteProject(input), /section anchor/);
});

test('compiles an isolated Astro project with generated design tokens', async () => {
  const parent = await mkdtemp(join(tmpdir(), 'buyersite-'));
  const target = join(parent, 'northstar');
  try {
    const custom = { ...project(), siteType: 'luxury' };
    const result = await compileWebsiteProject(custom, target);
    assert.equal(result.pageCount, 2);
    const data = JSON.parse(await readFile(join(target, 'src/data/site-project.json'), 'utf8'));
    assert.equal(data.name, 'Northstar Studio');
    assert.equal(data.siteType, 'luxury');
    const css = await readFile(join(target, 'src/styles/design-system.css'), 'utf8');
    assert.match(css, /--color-canvas: #f5f2ec/);
    await assert.rejects(() => compileWebsiteProject(custom, target), /output already exists/);
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});
