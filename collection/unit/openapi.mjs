const ref = (name) => ({ $ref: `#/components/schemas/${name}` });
const text = (maxLength, description) => ({
  type: 'string',
  minLength: 1,
  maxLength,
  ...(description ? { description } : {}),
});
const integer = (minimum = 0, maximum) => ({
  type: 'integer',
  minimum,
  ...(maximum === undefined ? {} : { maximum }),
});
const object = (properties, required = [], extra = {}) => ({
  type: 'object',
  properties,
  required,
  ...extra,
});
const array = (items, extra = {}) => ({ type: 'array', items, ...extra });
const envelope = (data) =>
  object({ ok: { const: true }, data }, ['ok', 'data'], { additionalProperties: false });
const jsonContent = (schema) => ({ 'application/json': { schema } });
const response = (
  schema = { type: 'object' },
  description = 'Successful enterprise-scoped result',
) => ({ description, content: jsonContent(envelope(schema)) });
const error = (description) => ({ description, content: jsonContent(ref('ErrorResponse')) });
const commonErrors = {
  400: error('Invalid request, input bounds or state conflict; inspect error.code'),
  401: {
    ...error('Missing or invalid bearer credential'),
    headers: { 'WWW-Authenticate': { schema: { const: 'Bearer' } } },
  },
  403: error('Insufficient role or a Host/Origin mismatch'),
  404: error('Route or enterprise-scoped record not found'),
  500: error('Internal operation failed; private diagnostics are not returned'),
};
const entityParameter = {
  name: 'entity',
  in: 'query',
  required: true,
  schema: ref('EntityKey'),
  example: 'product:A1',
};
const queryText = (name, maximum, required = true) => ({
  name,
  in: 'query',
  required,
  schema: text(maximum),
});
const get = (summary, { parameters = [], schema, role = 'viewer', description } = {}) => ({
  summary,
  ...(description ? { description } : {}),
  'x-required-role': role,
  parameters,
  responses: { 200: response(schema), ...commonErrors },
});
const post = (summary, body, { role = 'operator', schema, description } = {}) => ({
  summary,
  ...(description ? { description } : {}),
  'x-required-role': role,
  requestBody: { required: true, content: jsonContent(ref(body)) },
  responses: {
    200: response(schema),
    ...commonErrors,
    413: error('JSON request exceeds its byte limit'),
  },
});
const etagHeader = {
  description:
    'Weak semantic validator W/"<version>". The opaque version identifies usable knowledge, not byte-identical telemetry.',
  schema: { type: 'string', pattern: '^W/"[a-f0-9]{32}"$' },
};
const entitySelector = { oneOf: [ref('EntityKey'), ref('EntityInput')] };
const sourceReference = { source_id: text(256), revision: text(128) };
const requestId = text(
  200,
  'Stable per-actor identifier for retrying this exact action. Reuse with different content is rejected.',
);
const reason = text(2000);
const jobKinds = { type: 'string', enum: ['sync', 'analyze', 'learn', 'diagnose', 'evaluate'] };

const schemas = {
  ErrorResponse: object(
    {
      ok: { const: false },
      error: object({ code: text(100), message: { type: 'string' } }, ['code', 'message']),
    },
    ['ok', 'error'],
  ),
  EntityKey: { type: 'string', pattern: '^(company|product):.+$', maxLength: 208 },
  EntityInput: object({ type: { enum: ['company', 'product'] }, id: text(200), label: text(200) }, [
    'type',
    'id',
  ]),
  Entity: object({ type: { enum: ['company', 'product'] }, id: text(200), label: text(200) }, [
    'type',
    'id',
    'label',
  ]),
  DocumentOrigin: object(
    {
      filename: text(256),
      sha256: { type: 'string', pattern: '^[a-f0-9]{64}$' },
      bytes: integer(1, 128 * 1024 * 1024),
      pages: integer(1, 1000),
      start_page: integer(1, 1000),
      end_page: integer(1, 1000),
    },
    ['filename', 'sha256', 'bytes', 'pages', 'start_page', 'end_page'],
    {
      description: 'Original PDF verified by the private host before importing a bounded excerpt.',
    },
  ),
  Locator: object(
    {
      kind: { enum: ['lines', 'page', 'sheet', 'image', 'audio'] },
      start_line: integer(1),
      end_line: integer(1),
      page: integer(1),
      excerpt_page: integer(1, 80),
      sheet: text(200),
      paragraph: integer(1),
      table: integer(1),
      row: integer(1),
      frame: integer(1),
      start_ms: { type: 'number', minimum: 0 },
      end_ms: { type: 'number', minimum: 0 },
    },
    ['kind'],
    {
      description:
        'Page is the original PDF page when document_origin is present; excerpt_page locates the stored excerpt. Printed folio numbers can differ. Audio without timestamps refers to the complete recording; DOCX lines follow extraction order.',
    },
  ),
  Evidence: object(
    {
      source_id: text(256),
      source_revision: text(128),
      sha256: { type: 'string', pattern: '^[a-f0-9]{64}$' },
      parse_id: text(200),
      segment_id: text(200),
      quote: text(4000),
      method: text(100),
      locator: ref('Locator'),
      document_origin: ref('DocumentOrigin'),
    },
    [
      'source_id',
      'source_revision',
      'sha256',
      'parse_id',
      'segment_id',
      'quote',
      'method',
      'locator',
    ],
  ),
  ConfirmedFact: object(
    {
      id: text(200),
      field: {
        type: 'string',
        pattern: '^(company|product)\\.[a-z][a-z0-9_]*(?:\\.[a-z][a-z0-9_]*)*$',
      },
      value: text(2000),
      evidence: array(ref('Evidence'), { minItems: 1, maxItems: 8 }),
      reviewed_at: { type: 'string', format: 'date-time' },
    },
    ['id', 'field', 'value', 'evidence', 'reviewed_at'],
    { additionalProperties: false },
  ),
  Completeness: object(
    Object.fromEntries(
      [
        'required',
        'satisfied',
        'missing',
        'conflict',
        'unconfirmed',
        'evidence_missing',
        'deferred',
        'optional_pending',
        'pending_sources',
      ].map((name) => [name, integer()]),
    ),
    [
      'required',
      'satisfied',
      'missing',
      'conflict',
      'unconfirmed',
      'evidence_missing',
      'deferred',
      'optional_pending',
      'pending_sources',
    ],
  ),
  Freshness: object(
    {
      status: {
        enum: ['not_configured', 'never_synced', 'syncing', 'ready', 'expired', 'unavailable'],
      },
      freshness_ms: integer(1000, 86_400_000),
      last_sync_at: { type: ['string', 'null'], format: 'date-time' },
      checked_at: { type: 'string', format: 'date-time' },
      document_count: integer(),
      error_code: text(100),
    },
    ['status', 'freshness_ms'],
  ),
  ConsumerKnowledge: object(
    {
      schema_version: { const: '1.0' },
      entity: ref('Entity'),
      ready: {
        type: 'boolean',
        description:
          'True only when required information, pending work and applicable source freshness are satisfied. A false value may still accompany a useful confirmed subset.',
      },
      facts: array(ref('ConfirmedFact')),
      disputed_fields: array({ type: 'string' }),
      completeness: ref('Completeness'),
      open_questions: integer(),
      blocked_reasons: array({ type: 'string' }),
      version: { type: 'string', pattern: '^[a-f0-9]{32}$' },
      generated_at: { type: 'string', format: 'date-time' },
      freshness: ref('Freshness'),
    },
    [
      'schema_version',
      'entity',
      'ready',
      'facts',
      'disputed_fields',
      'completeness',
      'open_questions',
      'blocked_reasons',
      'version',
      'generated_at',
      'freshness',
    ],
    {
      description:
        'Current confirmed, undisputed, authorized knowledge. Candidates, rejected facts, stale evidence and correction memory are excluded. Library-backed facts are withheld when library freshness cannot be established.',
    },
  ),
  Job: object(
    {
      id: text(200),
      kind: jobKinds,
      args: { type: 'object' },
      status: { enum: ['queued', 'running', 'retry_wait', 'succeeded', 'failed', 'cancelled'] },
      attempts: integer(0, 10),
      max_attempts: integer(1, 10),
      idempotency_key: text(200),
      created_at: integer(),
      updated_at: integer(),
      available_at: integer(),
      worker_id: { type: ['string', 'null'] },
      lease_expires_at: { type: ['integer', 'null'], minimum: 0 },
      result: {},
      progress: {},
      last_error_code: { type: ['string', 'null'] },
      error_code: { type: ['string', 'null'] },
      schedule_id: { type: ['string', 'null'] },
    },
    [
      'id',
      'kind',
      'args',
      'status',
      'attempts',
      'max_attempts',
      'created_at',
      'updated_at',
      'available_at',
    ],
    {
      description:
        'Durable job metadata. Timestamps are Unix milliseconds. Lease tokens are never returned through HTTP. result/progress are bounded JSON; errors are sanitized codes.',
      additionalProperties: false,
    },
  ),
  Schedule: object(
    {
      id: text(200),
      kind: jobKinds,
      args: { type: 'object' },
      interval_ms: integer(1000, 31_536_000_000),
      intervalMs: integer(1000, 31_536_000_000),
      enabled: { type: 'boolean' },
      next_run_at: integer(),
      max_attempts: integer(1, 10),
      last_job_id: { type: ['string', 'null'] },
      updated_at: integer(),
    },
    ['id', 'kind', 'args', 'interval_ms', 'enabled', 'next_run_at', 'max_attempts', 'updated_at'],
  ),
  RegisterEntity: object(
    {
      entity: ref('EntityInput'),
      aliases: array(text(200), { maxItems: 30 }),
      profile_id: text(100),
    },
    ['entity'],
  ),
  Upload: object(
    {
      filename: text(256),
      media_type: text(128),
      base64: {
        type: 'string',
        minLength: 4,
        maxLength: 35 * 1024 * 1024,
        contentEncoding: 'base64',
      },
      entity: entitySelector,
      request_id: requestId,
      question_id: text(
        200,
        'Optional open question to which this source contributes; entity is then required.',
      ),
    },
    ['filename', 'media_type', 'base64', 'request_id'],
    {
      description:
        'Raw file limit: 25 MiB; JSON upload limit: 35 MiB. Upload stages a source and enqueues analysis. It does not confirm extracted facts.',
      dependentRequired: { question_id: ['entity'] },
    },
  ),
  AssignSource: object(
    {
      ...sourceReference,
      entity: entitySelector,
      classification_id: text(200),
      segment_ids: {
        anyOf: [
          array(text(128), { minItems: 1, maxItems: 1000, uniqueItems: true }),
          { type: 'null' },
        ],
      },
    },
    ['source_id', 'revision', 'entity'],
  ),
  RetireSource: object({ ...sourceReference, reason }, ['source_id', 'reason'], {
    description:
      'Omitting revision retires all known versions and prevents a later import from silently reactivating the source.',
  }),
  ResolveClassification: object(
    {
      id: text(200),
      entity: ref('EntityInput'),
      segment_ids: {
        anyOf: [
          array(text(128), { minItems: 1, maxItems: 1000, uniqueItems: true }),
          { type: 'null' },
        ],
      },
    },
    ['id', 'entity'],
  ),
  ReviewFact: object(
    {
      entity: entitySelector,
      fact_id: text(200),
      action: { enum: ['confirm', 'reject', 'correct'] },
      value: text(2000),
      reason,
      request_id: requestId,
      replace: { type: 'boolean', default: false },
    },
    ['entity', 'fact_id', 'action'],
    {
      description:
        'Correction requires value, reason and request_id. Replacing conflicting information requires an explicit reason.',
      allOf: [
        {
          if: { properties: { action: { const: 'correct' } }, required: ['action'] },
          then: { required: ['value', 'reason', 'request_id'] },
        },
      ],
    },
  ),
  AnswerQuestion: object(
    {
      entity: entitySelector,
      question_id: text(200),
      answer: text(2000),
      request_id: requestId,
      reason,
      replace: { type: 'boolean', default: false },
    },
    ['entity', 'question_id', 'answer', 'request_id'],
  ),
  DeferQuestion: object({ entity: entitySelector, question_id: text(200), reason: text(1000) }, [
    'entity',
    'question_id',
    'reason',
  ]),
  ResumeField: object({ entity: entitySelector, field: text(1000) }, ['entity', 'field']),
  LinkSupplement: object(
    {
      entity: entitySelector,
      question_id: text(200),
      replacement_source_id: text(256),
      replacement_revision: text(128),
      reason,
    },
    ['entity', 'question_id', 'replacement_source_id', 'replacement_revision', 'reason'],
  ),
  AnalyzeArgs: object(
    {
      ...sourceReference,
      entity: entitySelector,
      reparse: { type: 'boolean' },
      question_id: text(200),
    },
    ['source_id', 'revision'],
  ),
  LearnArgs: object({
    entity: entitySelector,
    force: { type: 'boolean' },
    reparse: { type: 'boolean' },
  }),
  EnqueueJob: object(
    {
      kind: jobKinds,
      args: {
        type: 'object',
        description:
          'Bounded JSON (64 KiB). No credentials, enterprise/actor overrides or host configuration. Source/entity references are verified during execution.',
      },
      request_id: text(150),
    },
    ['kind', 'request_id'],
    {
      allOf: [
        {
          if: { properties: { kind: { const: 'analyze' } }, required: ['kind'] },
          then: { required: ['args'], properties: { args: ref('AnalyzeArgs') } },
        },
        {
          if: { properties: { kind: { const: 'learn' } }, required: ['kind'] },
          then: { properties: { args: ref('LearnArgs') } },
        },
      ],
    },
  ),
  InterviewCreate: object(
    {
      entity: entitySelector,
      request_id: requestId,
      goal_fields: array(text(600), { maxItems: 32 }),
    },
    ['entity'],
  ),
  InterviewAction: object({ session_id: text(200), expected_version: integer(1), reason }, [
    'session_id',
    'expected_version',
  ]),
  InterviewReply: object(
    {
      session_id: text(200),
      expected_version: integer(1),
      question_id: text(200),
      text: text(20000),
      request_id: requestId,
    },
    ['session_id', 'expected_version', 'question_id', 'text', 'request_id'],
  ),
  InterviewFeedback: object(
    {
      session_id: text(200),
      expected_version: integer(1),
      field: text(600),
      outcome: { enum: ['prioritize', 'later', 'clear', 'helpful', 'not_helpful'] },
      reason,
    },
    ['session_id', 'expected_version', 'outcome'],
  ),
  GraphPropose: object(
    {
      subject: entitySelector,
      predicate: text(100),
      object: object({ type: text(100), id: text(200), label: text(2000) }, ['type']),
      evidence: array(
        object({ entity: entitySelector, fact_id: text(200) }, ['entity', 'fact_id']),
        { minItems: 1, maxItems: 8 },
      ),
      reason,
      origin: { enum: ['human', 'model'] },
      request_id: requestId,
    },
    ['subject', 'predicate', 'object', 'evidence', 'reason'],
  ),
  GraphReview: object(
    {
      id: text(200),
      action: { enum: ['confirm', 'reject', 'withdraw'] },
      reason,
      request_id: requestId,
    },
    ['id', 'action', 'reason'],
  ),
  JobAction: object({ id: text(200) }, ['id']),
  PutSchedule: object(
    {
      id: text(200),
      kind: jobKinds,
      args: { type: 'object' },
      intervalMs: integer(1000, 31_536_000_000),
      enabled: { type: 'boolean', default: true },
      maxAttempts: { ...integer(1, 10), default: 3 },
    },
    ['id', 'kind', 'intervalMs'],
    {
      description:
        'The initial tick is due immediately. Identical updates preserve cadence. Missed ticks coalesce and a schedule has at most one unfinished job. Removing a schedule does not cancel a queued job.',
    },
  ),
};

/** Stable consumer contract and authenticated management/discovery surface. */
export const openapi = {
  openapi: '3.1.0',
  info: {
    title: 'Buyersite independent knowledge unit',
    version: '1.2.0',
    description:
      'An independently hosted, tenant-bound knowledge unit. The host configures the enterprise, actors, model processors and library adapter. All /v1 routes require a bearer credential. Roles are cumulative: viewer reads, operator imports/schedules, reviewer confirms/corrects/answers. Generic login assets and /healthz contain no private tenant data. Responses use Cache-Control: no-store. JSON requests are limited to 256 KiB except /v1/uploads (35 MiB); credentials or host identity cannot be supplied in request bodies.',
  },
  servers: [{ url: '/' }],
  security: [{ bearerAuth: [] }],
  components: {
    securitySchemes: {
      bearerAuth: {
        type: 'http',
        scheme: 'bearer',
        description:
          'A host-issued credential of at least 32 characters; never sent in the URL or persisted by the UI.',
      },
    },
    schemas,
  },
  paths: {
    '/healthz': {
      get: {
        summary: 'Process liveness without private data',
        security: [],
        responses: {
          200: {
            description:
              'Process is serving requests; does not attest that model/library adapters are connected',
            content: jsonContent(
              object(
                {
                  ok: { const: true },
                  service: { const: 'buyersite-knowledge-unit' },
                  api_version: { const: '1.0' },
                },
                ['ok', 'service', 'api_version'],
              ),
            ),
          },
          403: commonErrors[403],
        },
      },
    },
    '/v1/session': { get: get('Host-bound identity and actual processor capabilities') },
    '/v1/overview': { get: get('Enterprise-scoped counts and library freshness') },
    '/v1/entities': {
      get: get('Registered companies and products'),
      post: post('Register or update an entity', 'RegisterEntity', { schema: ref('Entity') }),
    },
    '/v1/knowledge/export': {
      get: {
        ...get('Versioned confirmed knowledge for downstream consumers', {
          parameters: [entityParameter],
          schema: ref('ConsumerKnowledge'),
        }),
        description:
          'Only current confirmed, undisputed facts are exported. ready=false means completeness or source freshness is not satisfied. Candidate values and correction memory never appear. ETag is a weak semantic validator: generated_at and nonsemantic telemetry may change while the version remains stable. Conditional GET uses weak If-None-Match comparison, including a comma-separated tag list or *. Re-fetch after source, review, conflict or freshness changes; private responses remain no-store.',
        parameters: [
          entityParameter,
          {
            name: 'If-None-Match',
            in: 'header',
            required: false,
            schema: { type: 'string' },
            example: 'W/"d3a87d8ad37834a4f507a9a88aadac60"',
          },
        ],
        responses: {
          ...commonErrors,
          200: { ...response(ref('ConsumerKnowledge')), headers: { ETag: etagHeader } },
          304: {
            description: 'The current semantic knowledge version matches. Response has no body.',
            headers: { ETag: etagHeader },
          },
        },
      },
    },
    '/v1/knowledge': {
      get: get('Review workspace including candidates and historical evidence', {
        parameters: [entityParameter],
      }),
    },
    '/v1/questions': {
      get: get('Prioritized current questions with pagination', {
        parameters: [
          entityParameter,
          { name: 'limit', in: 'query', schema: { ...integer(1, 100), default: 100 } },
          { name: 'offset', in: 'query', schema: { ...integer(), default: 0 } },
        ],
      }),
    },
    '/v1/sources': { get: get('Sources, versions, associations and lifecycle states') },
    '/v1/source': {
      get: get('Exact source evidence and parse segments', {
        parameters: [
          queryText('source_id', 256),
          queryText('revision', 128),
          { ...entityParameter, required: false },
        ],
        description:
          'Supply entity for a registered source association; omit it to inspect the internal intake association.',
      }),
    },
    '/v1/profiles': {
      get: get('Available company/product learning goals', {
        parameters: [{ name: 'type', in: 'query', schema: { enum: ['company', 'product'] } }],
      }),
    },
    '/v1/diagnostics': {
      get: get('Latest persisted connection checks; null report means not checked'),
    },
    '/v1/evaluation': {
      get: get('Latest labelled evaluation report or null', {
        schema: { type: ['object', 'null'] },
      }),
    },
    '/v1/graph': {
      get: get('Evidence-backed knowledge relationships', {
        parameters: [
          { ...entityParameter, required: false },
          { name: 'includeCandidates', in: 'query', schema: { type: 'boolean' } },
          { name: 'includeHistory', in: 'query', schema: { type: 'boolean' } },
          { name: 'limit', in: 'query', schema: integer(1, 100) },
          { name: 'offset', in: 'query', schema: integer(0, 5000) },
          { name: 'entity_offset', in: 'query', schema: integer(0, 1000) },
        ],
        description:
          'Default reads exclude unconfirmed, conflicting, stale and withdrawn relationships. History retains clearly labelled evidence snapshots. Descriptor nodes preserve complete field statements, including conditions and negations.',
      }),
    },
    '/v1/graph/predicates': {
      get: get('Supported relationship predicates and required evidence fields'),
    },
    '/v1/graph/propose': {
      post: post('Propose a relationship with scoped supporting facts', 'GraphPropose'),
    },
    '/v1/graph/review': {
      post: post('Review a proposed relationship with current confirmed evidence', 'GraphReview', {
        role: 'reviewer',
      }),
    },
    '/v1/interviews': {
      get: get('Actor-owned persistent interviews', {
        role: 'operator',
        parameters: [{ ...entityParameter, required: false }],
      }),
      post: post('Start an interview from current knowledge gaps', 'InterviewCreate'),
    },
    '/v1/interview': {
      get: get('Read a saved interview without advancing its state', {
        role: 'operator',
        parameters: [queryText('session_id', 200)],
      }),
    },
    '/v1/interview/memory': {
      get: get(
        'Separated current facts, corrections, aliases, unverified dialogue and strategy layers',
        { role: 'operator', parameters: [queryText('session_id', 200)] },
      ),
    },
    '/v1/interview/advance': {
      post: post('Refresh job/review status and choose the next question', 'InterviewAction'),
    },
    '/v1/interview/reply': {
      post: post(
        'Persist an unverified answer and enqueue extraction through an idempotent outbox',
        'InterviewReply',
      ),
    },
    '/v1/interview/pause': {
      post: post('Pause without completing unresolved questions', 'InterviewAction'),
    },
    '/v1/interview/resume': {
      post: post('Resume using current source-aware knowledge', 'InterviewAction'),
    },
    '/v1/interview/feedback': {
      post: post(
        'Remember interview priorities without changing knowledge facts',
        'InterviewFeedback',
      ),
    },
    '/v1/plan': { get: get('Prioritized learning plan and concrete missing materials') },
    '/v1/conversation': {
      get: get('Persisted follow-up conversation and current questions', {
        parameters: [entityParameter],
      }),
    },
    '/v1/classifications': { get: get('Identity recognition inbox for explicit assignment') },
    '/v1/jobs': {
      get: get('Latest 100 durable jobs without lease credentials', {
        schema: object({ items: array(ref('Job')) }, ['items']),
      }),
      post: post(
        'Enqueue sync, analyze, learn, diagnose or evaluate with an actor-scoped idempotency key',
        'EnqueueJob',
        { schema: ref('Job') },
      ),
    },
    '/v1/jobs/events': {
      get: get('Latest 100 durable events in chronological order', {
        parameters: [queryText('id', 200, false)],
      }),
    },
    '/v1/jobs/cancel': {
      post: post('Cancel an unfinished job and fence its worker', 'JobAction', {
        schema: ref('Job'),
      }),
    },
    '/v1/jobs/retry': {
      post: post('Retry a failed or cancelled job', 'JobAction', { schema: ref('Job') }),
    },
    '/v1/schedules': {
      get: get('Durable recurring schedules', {
        schema: object({ items: array(ref('Schedule')) }, ['items']),
      }),
      post: post('Create or update a recurring schedule', 'PutSchedule', {
        schema: ref('Schedule'),
      }),
      delete: {
        summary: 'Remove a schedule without cancelling existing jobs',
        'x-required-role': 'operator',
        parameters: [queryText('id', 200)],
        responses: {
          200: response(object({ removed: { type: 'boolean' } }, ['removed'])),
          ...commonErrors,
        },
      },
    },
    '/v1/uploads': {
      post: {
        ...post('Upload original or supplemental material', 'Upload'),
        responses: {
          ...post('Upload original or supplemental material', 'Upload').responses,
          429: error('Two uploads are currently being processed; retry later'),
        },
      },
    },
    '/v1/source/assign': {
      post: post('Associate an exact source version with an entity', 'AssignSource'),
    },
    '/v1/source/retire': {
      post: post('Retire a source or one version and invalidate dependent facts', 'RetireSource'),
    },
    '/v1/classifications/resolve': {
      post: post(
        'Confirm a classification and optionally register a new entity',
        'ResolveClassification',
      ),
    },
    '/v1/review': {
      post: post('Confirm, reject or correct a candidate fact', 'ReviewFact', { role: 'reviewer' }),
    },
    '/v1/answer': {
      post: post('Answer a question or defer with an explicit unknown response', 'AnswerQuestion', {
        role: 'reviewer',
      }),
    },
    '/v1/defer': {
      post: post('Defer a current question while retaining the incomplete state', 'DeferQuestion', {
        role: 'reviewer',
      }),
    },
    '/v1/resume': {
      post: post('Resume questions for a deferred field', 'ResumeField', { role: 'reviewer' }),
    },
    '/v1/supplement': {
      post: post(
        'Link an analyzed replacement source to a source-processing question',
        'LinkSupplement',
        { role: 'reviewer' },
      ),
    },
    '/v1/audit': {
      get: get('Enterprise-scoped knowledge, unit and job audit events', { role: 'reviewer' }),
    },
    '/v1/openapi.json': { get: get('This versioned OpenAPI discovery document') },
  },
};
