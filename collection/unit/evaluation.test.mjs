import test from 'node:test';
import assert from 'node:assert/strict';
import { runEvaluation, createFixtureProvider } from './evaluation.mjs';

test('synthetic evaluation reports actual counts and labels fixture-only coverage', async () => {
  const report = await runEvaluation();
  assert.equal(report.passed, report.fixture_count);
  assert.equal(report.precision, 1);
  assert.equal(report.recall, 1);
  assert.equal(report.evidence_validity, 1);
  assert.match(report.limitations[0], /not a measurement/);
  assert.equal(report.dataset_version, (await runEvaluation()).dataset_version);
});

test('evaluation counts missing facts, invented quotations and provider failures', async () => {
  const fixtures = [
    {
      id: 'one',
      entity: { type: 'product', id: 'A1' },
      text: '型号：A1',
      expected: [{ field: 'product.model', value: 'A1' }],
    },
  ];
  const absent = await runEvaluation({
    mode: 'configured_provider',
    fixtures,
    provider: { extract: async () => ({ facts: [] }) },
  });
  assert.equal(absent.recall, 0);
  assert.equal(absent.precision, null);
  assert.equal(absent.rows[0].missed, 1);
  const invented = await runEvaluation({
    mode: 'configured_provider',
    fixtures,
    provider: {
      extract: async () => ({
        facts: [
          {
            field: 'product.model',
            value: 'A1',
            confidence: 1,
            evidence: [{ segment_id: 'missing', quote: 'made up' }],
          },
        ],
      }),
    },
  });
  assert.equal(invented.rows[0].error_code, 'INVALID_EVIDENCE');
  assert.equal(invented.evidence_validity, 0);
  assert.equal(invented.passed, 0);
});

test('evaluation requires a configured provider and respects cancellation after awaited calls', async () => {
  await assert.rejects(runEvaluation({ mode: 'configured_provider' }), {
    code: 'PROVIDER_NOT_CONFIGURED',
  });
  const controller = new AbortController();
  const fixture = createFixtureProvider();
  await assert.rejects(
    runEvaluation({
      mode: 'configured_provider',
      signal: controller.signal,
      provider: {
        extract: async (input) => {
          controller.abort();
          return fixture.extract(input);
        },
      },
    }),
    { code: 'EVALUATION_CANCELLED' },
  );
});
