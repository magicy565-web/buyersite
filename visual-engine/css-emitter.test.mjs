import test from 'node:test';
import assert from 'node:assert/strict';
import { emitDesignTokensCss } from './css-emitter.mjs';

const design = {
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
};

test('emits deterministic CSS custom properties from validated tokens', () => {
  const css = emitDesignTokensCss(design);
  assert.match(css, /--color-canvas: #f5f2ec/);
  assert.match(css, /--font-display: DM Serif Display/);
  assert.match(css, /prefers-reduced-motion/);
});

test('rejects CSS injection through shadow and font tokens', () => {
  assert.throws(() => emitDesignTokensCss({ ...design, tokens: { ...design.tokens, shadows: { ...design.tokens.shadows, soft: '0px 0px 0px red; body { display:none }' } } }), /INVALID_DESIGN_SYSTEM/);
  assert.throws(() => emitDesignTokensCss({ ...design, type: { ...design.type, heading: 'Arial; body { display:none }' } }), /INVALID_DESIGN_SYSTEM/);
});
