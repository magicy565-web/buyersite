import test from 'node:test';
import assert from 'node:assert/strict';
import { createDesignModelAdapter } from './model-adapter.mjs';

test('requires a configured API key and HTTPS endpoint', () => {
  assert.throws(() => createDesignModelAdapter({ apiKey: '', model: 'test' }), /MODEL_API_KEY_REQUIRED/);
  assert.throws(() => createDesignModelAdapter({ apiKey: 'x', endpoint: 'http://localhost/v1', model: 'test' }), /MODEL_ENDPOINT_MUST_BE_HTTPS/);
});

test('validates structured model response before returning a design system', async () => {
  const expected = {
    version: '1.0.0',
    identity: { name: 'Studio', industry: 'Design', audience: 'Clients', artDirection: 'A considered editorial visual direction.', references: [] },
    tokens: {
      colors: { canvas: '#f5f2ec', ink: '#202a25', brand: '#315a50', accent: '#c36d4b', muted: '#777b75' },
      spacing: { xs: '0.25rem', sm: '0.5rem', md: '1rem', lg: '2rem' },
      radii: { sm: '0.25rem', md: '0.75rem', lg: '1rem' },
      shadows: { soft: '0px 8px 24px rgba(0,0,0,.08)', raised: '0px 20px 60px rgba(0,0,0,.12)' },
      borders: { subtle: '1px solid #ddd8cf', strong: '2px solid #202a25' }
    },
    type: { display: 'DM Serif Display', heading: 'DM Sans', body: 'Georgia', label: 'Arial', scale: ['0.75rem','0.875rem','1rem','1.25rem','1.75rem'] },
    layout: { maxWidth: '88rem', grid: 'editorial', breakpoints: { mobile: 390, tablet: 768, desktop: 1200 }, pageRhythm: 'Alternating editorial sections.' },
    components: ['hero-split','feature-grid','image-gallery','cta-panel'],
    motion: { principle: 'Subtle transitions.', reducedMotion: true }
  };
  const fetchImpl = async (_url, init) => {
    assert.equal(init.method, 'POST');
    assert.equal(init.headers.authorization, 'Bearer secret');
    const { schema, strict } = JSON.parse(init.body).response_format.json_schema;
    assert.equal(strict, true);
    const checkObjects = (node) => {
      if (node.type === 'object') {
        assert.equal(node.additionalProperties, false);
        assert.deepEqual([...node.required].sort(), Object.keys(node.properties).sort());
        Object.values(node.properties).forEach(checkObjects);
      }
      if (node.items) checkObjects(node.items);
    };
    checkObjects(schema);
    return { ok: true, json: async () => ({ choices: [{ message: { content: JSON.stringify(expected) } }] }) };
  };
  const adapter = createDesignModelAdapter({ apiKey: 'secret', model: 'test-model', fetchImpl });
  const result = await adapter.generateDesignSystem({ business: 'Design studio', audience: 'Clients', goals: ['Show work'], siteType: 'creative' });
  assert.equal(result.identity.name, 'Studio');
  assert.match(result.fingerprint, /^[a-f0-9]{64}$/);
});

test('rejects malformed JSON returned by provider', async () => {
  const adapter = createDesignModelAdapter({ apiKey: 'secret', model: 'test', fetchImpl: async () => ({ ok: true, json: async () => ({ choices: [{ message: { content: 'not json' } }] }) }) });
  await assert.rejects(() => adapter.generateDesignSystem({ business: 'Studio', audience: 'Clients', goals: [] }), /MODEL_INVALID_JSON/);
});
