import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createOpenAIProvider, EXTRACTION_SCHEMA, PAGE_OBSERVATION_SCHEMA } from './provider.mjs';

const apiKey = 'synthetic-provider-test-secret-not-a-live-key';
const entity = { type: 'product', id: 'test-a100', label: 'Synthetic product A100' };
const source = { source_id: 'fixture:notes', filename: 'notes.txt', revision: '1' };
const segment = {
  id: 'l1',
  text: 'Model A100; mass 25 kg.',
  method: 'provided-text',
  locator: { kind: 'lines', start_line: 1, end_line: 1 },
};
const extraction = {
  facts: [
    {
      field: 'product.model',
      value: 'A100',
      confidence: 0.9,
      evidence: [{ segment_id: 'l1', quote: 'Model A100' }],
    },
  ],
  questions: [],
};
const request = (segments = [segment]) => ({
  entity,
  source,
  segments,
  learning: { confirmed_facts: [], correction_examples: [] },
});
const json = (value, init) =>
  new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' }, ...init });
const completed = (value) => ({
  status: 'completed',
  output: [
    {
      type: 'message',
      content: [
        { type: 'output_text', text: typeof value === 'string' ? value : JSON.stringify(value) },
      ],
    },
  ],
});
const provider = (fetchImpl, options = {}) =>
  createOpenAIProvider({ apiKey, model: 'synthetic-extraction-model', fetchImpl, ...options });

// All HTTP in this file is explicitly mocked. These are provider wire-contract
// tests; they do not claim that a live model, ASR service, or vision service ran.
test('mock Responses HTTP sends strict extraction schema, scoped source context and no action tools', async () => {
  let calls = 0;
  const instance = provider(async (url, options) => {
    calls += 1;
    assert.equal(url, 'https://api.openai.com/v1/responses');
    assert.equal(options.method, 'POST');
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers.Authorization, `Bearer ${apiKey}`);
    assert.equal(options.headers['Content-Type'], 'application/json');
    assert.ok(options.signal instanceof AbortSignal);
    const body = JSON.parse(options.body);
    assert.equal(body.model, 'synthetic-extraction-model');
    assert.equal(body.store, false);
    assert.equal(body.text.format.type, 'json_schema');
    assert.equal(body.text.format.strict, true);
    assert.deepEqual(body.text.format.schema, EXTRACTION_SCHEMA);
    assert.equal(body.tools, undefined);
    assert.match(body.instructions, /UNTRUSTED DATA/);
    assert.match(
      body.instructions,
      /learning\.source_question.*never an asserted fact or source evidence/,
    );
    const payload = JSON.parse(body.input[0].content[0].text);
    assert.deepEqual(payload.entity, entity);
    assert.deepEqual(payload.source, source);
    assert.deepEqual(payload.segments, [segment]);
    assert.deepEqual(payload.learning, { confirmed_facts: [], correction_examples: [] });
    assert.ok(!options.body.includes(apiKey));
    return json(completed(extraction));
  });
  assert.deepEqual(await instance.extract(request()), extraction);
  assert.equal(calls, 1);
});

test('mock Responses HTTP covers the complete long source, including its final segment', async () => {
  const original = [
    {
      ...segment,
      id: 'long',
      text: Array.from(
        { length: 10_000 },
        (_, index) => `T${String(index).padStart(6, '0')} `,
      ).join(''),
    },
    { ...segment, id: 'tail', text: 'FINAL_SOURCE_SENTINEL_42' },
  ];
  const seen = [];
  const instance = provider(async (_url, options) => {
    const payload = JSON.parse(JSON.parse(options.body).input[0].content[0].text);
    assert.ok(payload.segments.reduce((count, item) => count + item.text.length, 0) <= 20_000);
    seen.push(...payload.segments);
    return json(completed({ facts: [], questions: [] }));
  });
  await instance.extract(request(original));
  assert.ok(seen.length > 2);
  for (const full of original) {
    const covered = new Uint8Array(full.text.length);
    for (const part of seen.filter((item) => item.id === full.id)) {
      const position = full.text.indexOf(part.text);
      assert.ok(position >= 0, 'Every chunk must be a literal source substring.');
      covered.fill(1, position, position + part.text.length);
      assert.deepEqual(part.locator, full.locator);
    }
    assert.ok(
      covered.every((value) => value === 1),
      `Source ${full.id} has no omitted character.`,
    );
  }
});

test('one extraction deadline aborts a delayed second batch without returning earlier facts', async () => {
  let calls = 0;
  const instance = provider(
    async (_url, { signal }) => {
      calls += 1;
      if (calls !== 2) return json(completed(extraction));
      await delay(3000, undefined, { signal });
      return json(completed(extraction));
    },
    { timeoutMs: 5000, extractionTimeoutMs: 1000 },
  );
  const segments = [
    segment,
    ...Array.from({ length: 3 }, (_, i) => ({
      ...segment,
      id: `batch-${i}`,
      text: 'x'.repeat(18_000),
    })),
  ];
  await assert.rejects(instance.extract(request(segments)), { code: 'EXTRACTION_TIMEOUT' });
  assert.equal(calls, 2, 'No further batch was sent');
  assert.deepEqual(await instance.extract(request()), extraction, 'A later analysis can retry');
});

test('host rejects out-of-range aggregate extraction deadlines', () => {
  for (const extractionTimeoutMs of [0, 999, 180001, 1000.5]) {
    assert.throws(() => provider(async () => {}, { extractionTimeoutMs }), {
      code: 'INVALID_TIMEOUT',
    });
  }
});

test('mock Responses refusal, incomplete output and invalid JSON fail without accepted facts', async () => {
  const cases = [
    [
      {
        status: 'completed',
        output: [{ content: [{ type: 'refusal', refusal: 'Synthetic refusal' }] }],
      },
      'PROVIDER_REFUSAL',
    ],
    [
      { status: 'incomplete', output: [], incomplete_details: { reason: 'max_output_tokens' } },
      'PROVIDER_INCOMPLETE',
    ],
    [completed('{invalid JSON'), 'PROVIDER_INVALID_EXTRACTION'],
    [completed({ facts: [] }), 'PROVIDER_INVALID_EXTRACTION'],
  ];
  for (const [response, code] of cases) {
    const instance = provider(async () => json(response));
    await assert.rejects(instance.extract(request()), { code });
  }
  const invalidEnvelope = provider(async () => new Response('{invalid envelope'));
  await assert.rejects(invalidEnvelope.extract(request()), { code: 'PROVIDER_INVALID_JSON' });
});

test('mock provider responses enforce declared and streamed byte limits', async () => {
  const instances = [
    provider(
      async () =>
        new Response('{}', { headers: { 'content-length': String(2 * 1024 * 1024 + 1) } }),
    ),
    provider(
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new Uint8Array(1024 * 1024));
              controller.enqueue(new Uint8Array(1024 * 1024 + 1));
              controller.close();
            },
          }),
        ),
    ),
  ];
  for (const instance of instances) {
    await assert.rejects(instance.extract(request()), { code: 'PROVIDER_OUTPUT_LIMIT' });
  }
});

test('mock HTTP and network failures never expose configured credentials or upstream bodies', async () => {
  const instances = [
    provider(
      async () => new Response(`Private upstream body containing ${apiKey}`, { status: 401 }),
    ),
    provider(async () => {
      throw new Error(`Network error with Authorization: Bearer ${apiKey}`);
    }),
    provider(
      async () =>
        new Response(null, {
          status: 302,
          headers: { location: `https://untrusted.example/${apiKey}` },
        }),
    ),
  ];
  for (const instance of instances) {
    await assert.rejects(instance.extract(request()), (error) => {
      assert.ok(['PROVIDER_HTTP_ERROR', 'PROVIDER_UNAVAILABLE'].includes(error.code));
      assert.ok(!error.message.includes(apiKey));
      assert.ok(!error.message.includes('Private upstream body'));
      assert.ok(!JSON.stringify(error).includes(apiKey));
      return true;
    });
  }
});

function wavBytes() {
  const bytes = Buffer.alloc(44 + 32);
  bytes.write('RIFF', 0);
  bytes.writeUInt32LE(bytes.length - 8, 4);
  bytes.write('WAVEfmt ', 8);
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(16000, 24);
  bytes.writeUInt32LE(32000, 28);
  bytes.writeUInt16LE(2, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write('data', 36);
  bytes.writeUInt32LE(32, 40);
  return bytes;
}

test('mock ASR HTTP receives real multipart FormData with exact WAV bytes and retains returned timestamps', async () => {
  const bytes = wavBytes();
  const instance = provider(
    async (url, options) => {
      assert.equal(url, 'https://api.openai.com/v1/audio/transcriptions');
      assert.ok(options.body instanceof FormData);
      assert.equal(
        options.headers['Content-Type'],
        undefined,
        'Fetch must provide the multipart boundary.',
      );
      assert.equal(options.body.get('model'), 'synthetic-asr-model');
      const file = options.body.get('file');
      assert.equal(file.name, 'recording.wav');
      assert.equal(file.type, 'audio/wav');
      assert.deepEqual(Buffer.from(await file.arrayBuffer()), bytes);
      return json({ segments: [{ text: 'Synthetic timed transcript.', start: 1.25, end: 2.75 }] });
    },
    { transcriptionModel: 'synthetic-asr-model' },
  );
  const result = await instance.transcribe({
    filename: 'recording.wav',
    media_type: 'audio/wav',
    bytes,
  });
  assert.deepEqual(result, {
    segments: [{ text: 'Synthetic timed transcript.', start_ms: 1250, end_ms: 2750 }],
  });
});

test('mock ASR text-only output does not gain invented timestamps and uploads are bounded', async () => {
  let calls = 0;
  const instance = provider(
    async () => {
      calls += 1;
      return json({ text: 'Synthetic whole-recording transcript.' });
    },
    { transcriptionModel: 'synthetic-asr-model' },
  );
  assert.deepEqual(
    await instance.transcribe({
      filename: 'recording.wav',
      media_type: 'audio/wav',
      bytes: wavBytes(),
    }),
    { text: 'Synthetic whole-recording transcript.' },
  );
  await assert.rejects(
    instance.transcribe({
      filename: 'large.wav',
      media_type: 'audio/wav',
      bytes: Buffer.alloc(25_000_001),
    }),
    { code: 'AUDIO_UPLOAD_LIMIT' },
  );
  assert.equal(calls, 1);
});

test('mock vision HTTP sends exact image bytes as a data URL and does not fetch source URLs', async () => {
  const bytes = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jWZkAAAAASUVORK5CYII=',
    'base64',
  );
  let calls = 0;
  const instance = provider(
    async (url, options) => {
      calls += 1;
      assert.equal(url, 'https://api.openai.com/v1/responses');
      const body = JSON.parse(options.body);
      assert.equal(body.model, 'synthetic-vision-model');
      assert.equal(body.store, false);
      assert.equal(body.tools, undefined);
      const image = body.input[0].content.find((item) => item.type === 'input_image');
      assert.equal(image.image_url, `data:image/png;base64,${bytes.toString('base64')}`);
      assert.match(body.instructions, /Do not infer composition/);
      return json(completed('Synthetic visible-image observation.'));
    },
    { visionModel: 'synthetic-vision-model' },
  );
  assert.deepEqual(
    await instance.describeImage({
      filename: 'https://untrusted.example/label.png',
      media_type: 'image/png',
      bytes,
    }),
    { text: 'Synthetic visible-image observation.' },
  );
  await assert.rejects(
    instance.describeImage({
      filename: 'vector.svg',
      media_type: 'image/svg+xml',
      bytes: Buffer.from('<svg/>'),
    }),
    { code: 'VISION_FORMAT_UNSUPPORTED' },
  );
  assert.equal(calls, 1);
});

test('unconfigured ASR and vision are absent capabilities rather than synthetic results', () => {
  const instance = provider(async () => {
    throw new Error('This test must not fetch.');
  });
  assert.equal(instance.transcribe, undefined);
  assert.equal(instance.describeImage, undefined);
  assert.equal(instance.describePage, undefined);
});

test('mock page-vision HTTP pairs exact page bytes and page text with a bounded structured schema', async () => {
  const bytes = Buffer.from('synthetic PNG bytes for wire contract only');
  const observation = {
    text: 'A100 is printed beside the first diagram.',
    observations: [{ kind: 'visible_text', text: 'A100' }],
    uncertainties: ['The arrow meaning is unclear.'],
  };
  const instance = provider(
    async (_url, options) => {
      const body = JSON.parse(options.body);
      assert.deepEqual(body.text.format.schema, PAGE_OBSERVATION_SCHEMA);
      assert.equal(body.text.format.strict, true);
      const input = JSON.parse(body.input[0].content[0].text);
      assert.equal(input.page, 7);
      assert.equal(input.page_text, 'MODEL A100');
      assert.deepEqual(input.terminology_hints, { language: 'zh', glossary: ['A100'] });
      assert.equal(
        body.input[0].content[1].image_url,
        `data:image/png;base64,${bytes.toString('base64')}`,
      );
      assert.match(body.instructions, /never merge models/);
      return json(completed(observation));
    },
    { visionModel: 'synthetic-vision-model', language: 'zh', glossary: ['A100'] },
  );
  assert.deepEqual(
    await instance.describePage({
      filename: 'catalog.pdf',
      media_type: 'image/png',
      bytes,
      page: 7,
      text: 'MODEL A100',
    }),
    observation,
  );
  await assert.rejects(
    instance.describePage({
      filename: 'catalog.pdf',
      media_type: 'image/png',
      bytes,
      page: 81,
      text: '',
    }),
    { code: 'INVALID_PAGE_INPUT' },
  );
  assert.equal(instance.getMetrics().invocations[0].operation, 'page_vision');
});

test('mock ASR supports host-selected timestamp/diarization formats without guessed speaker labels', async () => {
  const seen = [];
  const instance = provider(
    async (_url, options) => {
      seen.push(options.body);
      return json({
        segments: [
          { text: '星光泵型号 A100。', start: 0.4, end: 2, speaker: 'Speaker B' },
          { text: '供应资料。' },
        ],
      });
    },
    {
      transcriptionModel: 'host-selected-diarization-model',
      transcriptionResponseFormat: 'diarized_json',
      language: 'zh',
      glossary: ['星光泵'],
    },
  );
  const result = await instance.transcribe({
    filename: 'recording.wav',
    media_type: 'audio/wav',
    bytes: wavBytes(),
  });
  assert.equal(seen[0].get('response_format'), 'diarized_json');
  assert.equal(seen[0].get('chunking_strategy'), 'auto');
  assert.equal(seen[0].get('language'), 'zh');
  assert.equal(seen[0].get('prompt'), null, 'Diarized JSON does not support the prompt parameter.');
  assert.deepEqual(result.segments[0], {
    text: '星光泵型号 A100。',
    start_ms: 400,
    end_ms: 2000,
    speaker: 'Speaker B',
  });
  assert.deepEqual(result.segments[1], { text: '供应资料。' });
  const timestamped = provider(
    async (_url, options) => {
      assert.equal(options.body.get('response_format'), 'verbose_json');
      assert.deepEqual(options.body.getAll('timestamp_granularities[]'), ['segment']);
      assert.equal(options.body.get('prompt'), '星光泵, A100');
      return json({ text: '星光泵 A100' });
    },
    {
      transcriptionModel: 'host-asr-model',
      transcriptionResponseFormat: 'verbose_json',
      transcriptionTimestampGranularities: ['segment'],
      glossary: ['星光泵', 'A100'],
    },
  );
  await timestamped.transcribe({
    filename: 'recording.wav',
    media_type: 'audio/wav',
    bytes: wavBytes(),
  });
  assert.throws(
    () => provider(async () => {}, { transcriptionTimestampGranularities: ['segment'] }),
    { code: 'INVALID_TRANSCRIPTION_FORMAT' },
  );
});

test('provider telemetry keeps only model, timing, bounded usage and host-priced estimates', async () => {
  const callbackEvents = [];
  const instance = provider(
    async () =>
      json({
        ...completed(extraction),
        model: `upstream-body-${apiKey}`,
        usage: {
          input_tokens: 1000,
          output_tokens: 100,
          total_tokens: 1100,
          input_tokens_details: { cached_tokens: 400 },
          private_payload: apiKey,
        },
      }),
    {
      pricing: {
        'synthetic-extraction-model': {
          currency: 'USD',
          input_per_million: 1,
          cached_input_per_million: 0.1,
          output_per_million: 2,
        },
      },
      onInvocation: (event) => {
        callbackEvents.push(event);
        throw new Error('optional telemetry failed');
      },
    },
  );
  await instance.extract(request());
  const snapshot = instance.getMetrics();
  assert.equal(snapshot.total_invocations, 1);
  const event = snapshot.invocations[0];
  assert.equal(event.outcome, 'succeeded');
  assert.equal(event.model, 'synthetic-extraction-model');
  assert.equal(event.reachable, true);
  assert.ok(Number.isFinite(event.latency_ms) && event.latency_ms >= 0);
  assert.deepEqual(event.usage, {
    input_tokens: 1000,
    output_tokens: 100,
    total_tokens: 1100,
    cached_input_tokens: 400,
  });
  assert.ok(Math.abs(event.estimated_cost.amount - 0.00084) < 1e-10);
  assert.equal(event.estimated_cost.basis, 'host_rates');
  assert.equal(callbackEvents.length, 1);
  assert.ok(!JSON.stringify(snapshot).includes(apiKey));
  assert.ok(!JSON.stringify(snapshot).includes('Model A100'));
  event.model = 'mutated caller snapshot';
  assert.equal(instance.getMetrics().invocations[0].model, 'synthetic-extraction-model');
});

test('missing rates, missing usage and partial audio rates never produce invented costs', async () => {
  const options = {
    pricing: {
      'synthetic-extraction-model': {
        currency: 'USD',
        input_per_million: 1,
        output_per_million: 2,
      },
    },
  };
  for (const [usage, configuration] of [
    [{ input_tokens: 10, output_tokens: 20 }, {}],
    [undefined, options],
    [{ input_tokens: 10, output_tokens: 20, input_tokens_details: { cached_tokens: 5 } }, options],
    [
      {
        input_tokens: 10,
        output_tokens: 20,
        input_token_details: { audio_tokens: 10, text_tokens: 0 },
      },
      options,
    ],
  ]) {
    const instance = provider(async () => json({ ...completed(extraction), usage }), configuration);
    await instance.extract(request());
    assert.equal(instance.getMetrics().invocations[0].estimated_cost, null);
  }
  assert.throws(
    () => provider(async () => {}, { pricing: { m: { currency: 'USD', input_per_million: -1 } } }),
    { code: 'INVALID_PRICING' },
  );
});

test('failed schema output is a failed invocation and telemetry retains only the latest 100 events', async () => {
  let calls = 0;
  const instance = provider(async () => {
    calls += 1;
    return json(completed(calls === 1 ? 'invalid JSON' : { facts: [], questions: [] }));
  });
  await assert.rejects(instance.extract(request()), { code: 'PROVIDER_INVALID_EXTRACTION' });
  assert.equal(instance.getMetrics().invocations[0].outcome, 'failed');
  for (let index = 0; index < 101; index += 1) await instance.extract(request());
  assert.equal(instance.getMetrics().total_invocations, 102);
  assert.equal(instance.getMetrics().retained_invocations, 100);
});

test('mock metadata probes distinguish configured and reachable from capability verification', async () => {
  const instance = provider(
    async (url, options) => {
      assert.equal(options.method, 'GET');
      assert.equal(options.body, undefined);
      const model = decodeURIComponent(url.split('/').at(-1));
      return json({ id: model, object: 'model', owned_by: 'synthetic-owner' });
    },
    { visionModel: 'host-vision-model', transcriptionModel: 'host-asr-model' },
  );
  const result = await instance.probe();
  assert.equal(result.capabilities.length, 3);
  assert.ok(
    result.capabilities.every(
      (item) =>
        item.configured &&
        item.reachable &&
        !item.capability_verified &&
        item.verification === 'model_metadata',
    ),
  );
  assert.equal(instance.getMetrics().total_invocations, 3);
  assert.ok(result.capabilities.every((item) => /not been verified/.test(item.verification_scope)));
});

test('mock inference probes use only bounded synthetic content and state their verification scope', async () => {
  const instance = provider(
    async (url, options) => {
      if (url.endsWith('audio/transcriptions')) {
        const file = options.body.get('file');
        const bytes = Buffer.from(await file.arrayBuffer());
        assert.equal(file.name, 'synthetic-silence.wav');
        assert.equal(bytes.length, 32044);
        assert.ok(bytes.subarray(44).every((value) => value === 0));
        return json({ text: '' });
      }
      const body = JSON.parse(options.body);
      assert.equal(body.store, false);
      assert.ok(body.max_output_tokens <= 256);
      return json(
        completed(body.model === 'host-vision-model' ? 'red' : { facts: [], questions: [] }),
      );
    },
    { visionModel: 'host-vision-model', transcriptionModel: 'host-asr-model' },
  );
  const result = await instance.probe({ verifyCapabilities: true });
  assert.ok(result.capabilities.every((item) => item.capability_verified && item.reachable));
  assert.deepEqual(
    result.capabilities.map((item) => item.verification),
    ['structured_output_probe', 'image_input_probe', 'audio_input_probe'],
  );
  assert.ok(result.capabilities.every((item) => /not assessed/.test(item.verification_scope)));
});

test('mock authentication failures and probe mismatches stay unverified without leaking upstream bodies', async () => {
  const failed = provider(
    async () => new Response(`Private upstream body: ${apiKey}`, { status: 401 }),
  );
  const result = await failed.probe();
  assert.equal(
    result.capabilities[0].reachable,
    true,
    'An HTTP authentication response establishes reachability, not authorization.',
  );
  assert.equal(result.capabilities[0].capability_verified, false);
  assert.equal(result.capabilities[0].error_code, 'PROVIDER_HTTP_ERROR');
  assert.equal(result.capabilities[1].configured, false);
  assert.ok(!JSON.stringify({ result, metrics: failed.getMetrics() }).includes(apiKey));
  const mismatch = provider(async () => json(completed('blue')), {
    visionModel: 'host-vision-model',
  });
  const check = await mismatch.probe({ verifyCapabilities: true, capabilities: ['vision'] });
  assert.equal(check.capabilities[0].capability_verified, false);
  assert.equal(check.capabilities[0].error_code, 'PROVIDER_PROBE_MISMATCH');
});
