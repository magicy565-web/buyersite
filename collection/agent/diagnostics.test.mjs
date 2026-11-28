import assert from 'node:assert/strict';
import { test } from 'node:test';
import { probeProcessors } from './diagnostics.mjs';
import { createOpenAIProvider } from './provider.mjs';

const python = process.env.CODEX_PRIMARY_RUNTIME_PYTHON || 'python3';
const check = (report, capability) =>
  report.processors.find((item) => item.capability === capability);

test('real local diagnostics distinguish imported parser dependencies from verified extraction', async () => {
  const report = await probeProcessors({ parserOptions: { python, ocrLanguage: 'eng' } });
  assert.equal(check(report, 'python').capability_verified, true);
  for (const capability of ['pdf', 'docx', 'xlsx', 'image']) {
    assert.equal(check(report, capability).configured, true);
    assert.equal(check(report, capability).reachable, true);
    assert.equal(check(report, capability).capability_verified, false);
    assert.equal(check(report, capability).verification, 'dependency_import');
  }
  assert.equal(check(report, 'ocr').reachable, true);
  assert.ok(check(report, 'ocr').installed_languages.includes('eng'));
  assert.equal(check(report, 'ocr').capability_verified, false);
  for (const capability of ['extraction', 'vision', 'transcription', 'library']) {
    assert.equal(check(report, capability).configured, false);
    assert.equal(check(report, capability).capability_verified, false);
  }
  assert.equal(report.metrics, null);
});

test('real local language inventory identifies unavailable OCR languages without installing anything', async () => {
  const report = await probeProcessors({
    parserOptions: { python, ocrLanguage: 'eng+synthetic_missing_language' },
  });
  assert.equal(check(report, 'ocr').configured, false);
  assert.equal(check(report, 'ocr').reachable, true);
  assert.deepEqual(check(report, 'ocr').missing_languages, ['synthetic_missing_language']);
  const absent = await probeProcessors({ parserOptions: { python: '/no-such-buyersite-python' } });
  assert.equal(check(absent, 'python').reachable, false);
  assert.equal(check(absent, 'python').error_code, 'PYTHON_UNAVAILABLE');
  assert.equal(check(absent, 'pdf').verification, 'not_checked');
});

test('custom hooks without a probe are configured but do not acquire synthetic reachability', async () => {
  const report = await probeProcessors({
    parserOptions: { python },
    provider: {
      extract: async () => {
        throw new Error('must not run source extraction');
      },
      describePage: async () => {
        throw new Error('must not run page extraction');
      },
    },
  });
  assert.equal(check(report, 'extraction').configured, true);
  assert.equal(check(report, 'vision').configured, true);
  assert.equal(check(report, 'vision').reachable, null);
  assert.equal(check(report, 'vision').capability_verified, false);
  assert.equal(check(report, 'vision').verification, 'not_checked');
});

test('mock remote diagnostics expose bounded status and inventory counts, not credentials or source metadata', async () => {
  const secret = 'synthetic-diagnostics-secret';
  let reads = 0;
  const provider = createOpenAIProvider({
    apiKey: secret,
    model: 'synthetic-model',
    fetchImpl: async () =>
      new Response(
        JSON.stringify({ id: 'synthetic-model', object: 'model', private_field: secret }),
      ),
  });
  const report = await probeProcessors({
    provider,
    parserOptions: { python },
    library: {
      listDocuments: async () => {
        reads += 1;
        return [{ filename: 'private-company-record.txt', confidential: secret }];
      },
      readDocument: async () => {
        throw new Error('source downloads are outside this probe');
      },
    },
  });
  assert.equal(reads, 1);
  assert.equal(check(report, 'extraction').reachable, true);
  assert.equal(check(report, 'extraction').capability_verified, false);
  assert.equal(check(report, 'library').document_count, 1);
  assert.equal(check(report, 'library').verification, 'library_list_probe');
  assert.equal(report.metrics.total_invocations, 1);
  assert.ok(!JSON.stringify(report).includes(secret));
  assert.ok(!JSON.stringify(report).includes('private-company-record'));
});

test('failed external probe callbacks cannot expose thrown upstream details', async () => {
  const report = await probeProcessors({
    parserOptions: { python },
    provider: {
      extract: async () => {},
      probe: async () => {
        throw new Error('private authorization credentials');
      },
    },
    library: {
      listDocuments: async () => {
        throw new Error('private source body');
      },
    },
  });
  assert.equal(check(report, 'extraction').verification, 'failed');
  assert.equal(check(report, 'extraction').capability_verified, false);
  assert.equal(check(report, 'library').verification, 'failed');
  assert.ok(!JSON.stringify(report).includes('private'));
  await assert.rejects(probeProcessors({ verifyCapabilities: 'yes' }), { code: 'INVALID_PROBE' });
  await assert.rejects(
    probeProcessors({ parserOptions: { ocrLanguage: 'eng; arbitrary-command' } }),
    { code: 'INVALID_PROCESSOR_CONFIG' },
  );
});
