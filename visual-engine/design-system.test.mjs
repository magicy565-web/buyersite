import test from 'node:test';
import assert from 'node:assert/strict';
import { createVisualBrief, validateDesignSystem } from './director.mjs';

const valid = {
  version: '1.0.0',
  identity: { name: 'Northstar Studio', industry: 'Architecture', audience: 'Design-conscious homeowners', artDirection: 'Quiet architectural editorial with tactile imagery and confident typography.', references: ['https://example.com'] },
  tokens: {
    colors: { canvas: '#f5f2ec', ink: '#1e2524', brand: '#315a50', accent: '#c36d4b', muted: '#777b75' },
    spacing: { xs: '0.25rem', sm: '0.5rem', md: '1rem', lg: '2rem' },
    radii: { sm: '0.25rem', md: '0.75rem', lg: '1.5rem' },
    shadows: { soft: '0px 8px 24px rgba(0,0,0,.08)', raised: '0px 20px 60px rgba(0,0,0,.12)' },
    borders: { subtle: '1px solid #ddd8cf', strong: '2px solid #1e2524' }
  },
  type: { display: 'Editorial Display', heading: 'Grotesk', body: 'Serif', label: 'Mono', scale: ['0.75rem', '0.875rem', '1rem', '1.25rem', '1.75rem', '2.5rem'] },
  layout: { maxWidth: '88rem', grid: 'asymmetric', breakpoints: { mobile: 390, tablet: 768, desktop: 1200 }, pageRhythm: 'Large opening, alternating image and text sections, restrained footer.' },
  components: ['hero-split', 'image-grid', 'testimonial', 'contact-panel'],
  motion: { principle: 'Subtle transitions; no motion that blocks reading.', reducedMotion: true }
};

test('validates and fingerprints a normalized design system', () => {
  const result = validateDesignSystem(valid);
  assert.match(result.fingerprint, /^[a-f0-9]{64}$/);
  assert.deepEqual(result.components, ['contact-panel', 'hero-split', 'image-grid', 'testimonial']);
});

test('rejects executable or malformed design tokens', () => {
  assert.throws(() => validateDesignSystem({ ...valid, tokens: { ...valid.tokens, colors: { ...valid.tokens.colors, canvas: 'url(javascript:alert(1))' } } }), /INVALID_DESIGN_SYSTEM/);
});

test('rejects unordered breakpoints and unknown grid systems', () => {
  assert.throws(() => validateDesignSystem({ ...valid, layout: { ...valid.layout, breakpoints: { mobile: 900, tablet: 768, desktop: 1200 } } }), /breakpoint order/);
  assert.throws(() => validateDesignSystem({ ...valid, layout: { ...valid.layout, grid: 'random-code' } }), /layout.grid/);
});

test('creates a bounded model brief without accepting executable output', () => {
  const brief = createVisualBrief({ business: 'An architecture studio', audience: 'Homeowners', goals: ['Show completed projects'], references: ['https://example.com', 'javascript:alert(1)'] });
  assert.equal(brief.references.length, 1);
  assert.match(brief.outputContract, /Do not return executable code/);
});
