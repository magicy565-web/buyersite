import test from 'node:test';
import assert from 'node:assert/strict';
import { getArtDirectionOptions, selectArtDirection } from './art-directions.mjs';

test('provides three meaningfully distinct options for each supported site type', () => {
  for (const type of ['luxury', 'saas', 'commerce', 'creative']) {
    const options = getArtDirectionOptions(type);
    assert.equal(options.length, 3);
    assert.equal(new Set(options.map((x) => x.id)).size, 3);
    assert.ok(options.every((x) => x.mood && x.palette && x.typography && x.imagery && x.layout));
  }
});

test('selection returns only a curated direction', () => {
  assert.equal(selectArtDirection('luxury', 'quiet-luxury').label, 'Quiet Luxury');
  assert.throws(() => selectArtDirection('luxury', 'arbitrary-css'), /UNKNOWN_ART_DIRECTION/);
});
