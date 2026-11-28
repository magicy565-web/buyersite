import { createInformationAgent } from '../agent/index.mjs';
import {
  KnowledgeError,
  entityKey,
  normalizeEntity,
  normalizeDocumentOrigin,
  requireText,
  sha256,
  stableId,
} from '../agent/contracts.mjs';
import { openUnitState, INTAKE_ENTITY } from './state.mjs';
import { classifySource } from './classify.mjs';
import { buildLearningPlan } from './planner.mjs';
import { listKnowledgeProfiles, requirementsForProfile } from './taxonomy.mjs';
import { openKnowledgeGraph, GRAPH_PREDICATES } from './graph.mjs';
import { createInterviewAgent } from './interview.mjs';
import { probeProcessors } from '../agent/diagnostics.mjs';
import { runEvaluation } from './evaluation.mjs';

const nowISO = () => new Date().toISOString();
const safeCode = (error) =>
  /^[A-Z][A-Z0-9_]{0,79}$/.test(error?.code) ? error.code : 'UNIT_OPERATION_FAILED';

/** Independently hosted service boundary. Principal and processors come from the host only. */
export function createKnowledgeUnit({
  databasePath,
  principal,
  library,
  provider,
  parserOptions = {},
  requirements,
  jobs,
  writeGuard = () => {},
  freshnessMs = 300_000,
  now = Date.now,
}) {
  if (!jobs) throw new KnowledgeError('JOBS_REQUIRED', 'A durable job store is required');
  if (!Number.isInteger(freshnessMs) || freshnessMs < 1000 || freshnessMs > 86_400_000)
    throw new KnowledgeError(
      'INVALID_FRESHNESS',
      'Freshness must be between one second and one day',
    );
  const state = openUnitState({ databasePath, ...principal, writeGuard });
  const core = createInformationAgent({
    databasePath,
    principal,
    library,
    provider,
    parserOptions,
    requirements: (target) =>
      (typeof requirements === 'function' ? requirements(target) : requirements) ??
      requirementsForProfile({
        entity: target,
        profileId: state.getEntity(entityKey(target))?.profile_id ?? undefined,
      }),
    learningHints: (target) => {
      const registered = state.getEntity(entityKey(target));
      return { aliases: registered?.aliases ?? [], profile_id: registered?.profile_id ?? null };
    },
    writeGuard,
  });
  let syncing = false;
  function guard() {
    if (writeGuard() === false)
      throw new KnowledgeError('WRITE_GUARD_REJECTED', 'This execution cannot write');
  }
  function entity(input) {
    const key = typeof input === 'string' ? input : entityKey(input);
    const found = state.getEntity(key);
    if (!found)
      throw new KnowledgeError('ENTITY_NOT_FOUND', 'Select a registered enterprise or product');
    return normalizeEntity(found);
  }
  function importLegacyEntities() {
    for (const found of core.listEntities())
      if (found.id !== INTAKE_ENTITY.id && !state.getEntity(entityKey(found)))
        state.putEntity({ entity: found });
    return state.listEntities();
  }
  function registerEntity(input) {
    if (!state.getEntity(entityKey(input.entity)) && state.listEntities().length >= 1000)
      throw new KnowledgeError(
        'ENTITY_LIMIT',
        'This unit supports at most 1000 registered entities',
      );
    const selectedProfile =
      input.profile_id ?? state.getEntity(entityKey(input.entity))?.profile_id ?? undefined;
    requirementsForProfile({ entity: normalizeEntity(input.entity), profileId: selectedProfile });
    const result = state.putEntity({ ...input, profile_id: selectedProfile });
    refreshPlan();
    return result;
  }
  function questions(input, { limit = 100, offset = 0 } = {}) {
    return core.getNextQuestions({ entity: entity(input), limit, offset });
  }
  function allQuestions(target) {
    const first = core.getNextQuestions({ entity: target, limit: 100 });
    const rows = [...first.questions];
    for (let offset = 100; offset < first.total_open; offset += 100)
      rows.push(...core.getNextQuestions({ entity: target, limit: 100, offset }).questions);
    return { ...first, questions: rows, has_more: false };
  }
  function libraryStatus() {
    const last = state.meta('library') ?? {
      status: library ? 'never_synced' : 'not_configured',
      last_sync_at: null,
    };
    if (last.status === 'ready' && now() - Date.parse(last.last_sync_at) > freshnessMs)
      return { ...last, status: 'expired', freshness_ms: freshnessMs };
    return { ...last, freshness_ms: freshnessMs };
  }
  function knowledge(input) {
    const result = core.getKnowledge({ entity: entity(input) });
    const remote = result.sources.some(
      (row) =>
        row.source_id.startsWith('library:') &&
        (row.active ||
          ['suspended', 'withdrawn', 'pending_refresh', 'rejected'].includes(row.lifecycle)),
    );
    const freshness = libraryStatus();
    return {
      ...result,
      ready: result.ready && (!remote || freshness.status === 'ready'),
      freshness,
      blocked_reasons: remote && freshness.status !== 'ready' ? ['LIBRARY_NOT_FRESH'] : [],
    };
  }
  function consumerKnowledge(input) {
    const result = knowledge(input);
    const active = result.facts.filter(
      (fact) => !fact.stale && ['candidate', 'confirmed'].includes(fact.status),
    );
    const values = new Map();
    for (const fact of active) {
      if (!values.has(fact.field)) values.set(fact.field, new Set());
      values.get(fact.field).add(fact.value.trim().replace(/\s+/g, ' '));
    }
    const disputed = [...values].filter(([, values]) => values.size > 1).map(([field]) => field);
    const facts = active
      .filter(
        (fact) =>
          fact.status === 'confirmed' &&
          !disputed.includes(fact.field) &&
          (result.freshness.status === 'ready' ||
            !fact.evidence.some((ref) => ref.source_id.startsWith('library:'))),
      )
      .map(({ id, field, value, evidence, reviewed_at }) => ({
        id,
        field,
        value,
        evidence,
        reviewed_at,
      }));
    const payload = {
      schema_version: '1.0',
      entity: result.entity,
      ready: result.ready,
      facts,
      disputed_fields: disputed,
      completeness: result.summary,
      open_questions: result.total_open,
      blocked_reasons: result.blocked_reasons,
      source_versions: result.sources.map(({ source_id, revision, lifecycle, generation }) => ({
        source_id,
        revision,
        lifecycle,
        generation,
      })),
      freshness_status: result.freshness.status,
    };
    return {
      ...payload,
      version: stableId(payload),
      generated_at: nowISO(),
      freshness: result.freshness,
    };
  }
  function sourceRows() {
    const found = new Map();
    for (const target of [INTAKE_ENTITY, ...state.listEntities()]) {
      const progress = core.getSourceProgress({ entity: target });
      for (const item of progress) {
        const source = core.inspectSource({
          entity: target,
          source_id: item.source_id,
          revision: item.revision,
        }).source;
        const key = `${source.source_id}\0${source.revision}`;
        const previous = found.get(key);
        const row = {
          ...source,
          status:
            progress.find((p) => p.source_id === source.source_id && p.revision === source.revision)
              ?.status ?? 'received',
          entity: target.id === INTAKE_ENTITY.id ? null : normalizeEntity(target),
          entities: previous?.entities ?? [],
        };
        if (target.id !== INTAKE_ENTITY.id) row.entities.push(normalizeEntity(target));
        found.set(key, row);
      }
    }
    return [...found.values()];
  }
  function inspectSource({ entity: target, source_id, revision }) {
    const result = core.inspectSource({
      entity: target ? entity(target) : INTAKE_ENTITY,
      source_id,
      revision: String(revision),
      includeSegments: true,
    });
    return { ...result, bindings: state.bindings(source_id, revision) };
  }
  function refreshPlan({ messages = true } = {}) {
    const plan = buildLearningPlan({
      classifications: state.listClassifications(),
      entities: state.listEntities(),
      questionsFor: allQuestions,
      library: libraryStatus(),
    });
    state.setMeta('plan', plan);
    if (messages)
      for (const target of state.listEntities()) {
        for (const question of core.getNextQuestions({ entity: target, limit: 3 }).questions)
          state.message({
            entity: target,
            role: 'assistant',
            text: `${question.question}\n${question.why}\n建议补充：${question.requested_materials.join('、')}`,
            question_id: question.id,
            id: stableId(entityKey(target), question.id, question.question),
            kind: 'question',
          });
      }
    return plan;
  }
  async function upload(
    { filename, media_type, base64, entity: target, request_id, question_id },
    { acceptedInterview = false, questionContext, documentOrigin: originInput } = {},
  ) {
    requireText(request_id, 'request_id', 200);
    requireText(filename, 'filename', 256);
    requireText(media_type, 'media_type', 128);
    if (
      typeof base64 !== 'string' ||
      base64.length > 35 * 1024 * 1024 ||
      base64.length % 4 !== 0 ||
      /[^A-Za-z0-9+/=]/.test(base64)
    )
      throw new KnowledgeError('INVALID_UPLOAD', 'Provide a base64 encoded file of at most 25 MiB');
    // A repeated-group regex over a valid 25 MiB file can overflow the RegExp stack.
    // Check the alphabet and short padding independently before bounded decoding.
    const padding = base64.indexOf('=');
    if (padding !== -1 && (padding < base64.length - 2 || !/^={1,2}$/.test(base64.slice(padding))))
      throw new KnowledgeError('INVALID_UPLOAD', 'Invalid base64 padding');
    const bytes = Buffer.from(base64, 'base64');
    if (!bytes.byteLength || bytes.byteLength > 25 * 1024 * 1024)
      throw new KnowledgeError('INVALID_ASSET_SIZE', 'An upload must contain 1 byte to 25 MiB');
    if (bytes.toString('base64') !== base64)
      throw new KnowledgeError('INVALID_UPLOAD', 'Use canonical base64 encoding');
    // This second argument belongs to the private host. HTTP upload bodies never
    // supply it; the brochure importer verifies snapshot and excerpt bytes first.
    const documentOrigin = normalizeDocumentOrigin(originInput);
    if (documentOrigin && media_type !== 'application/pdf')
      throw new KnowledgeError('INVALID_DOCUMENT_ORIGIN', 'Only PDF excerpts have page provenance');
    const selected = target ? entity(target) : INTAKE_ENTITY;
    if (question_id && !target)
      throw new KnowledgeError('ENTITY_REQUIRED', 'Supplemental material requires an entity');
    const baseDigest = stableId(
      filename,
      media_type,
      sha256(bytes),
      entityKey(selected),
      question_id ?? null,
    );
    const contextDigest = questionContext ? stableId(baseDigest, questionContext) : baseDigest;
    const digest = documentOrigin ? stableId(contextDigest, documentOrigin) : contextDigest;
    const receiptId = `upload:${principal.actorId}:${request_id}`;
    const legacyEntities = [
      selected,
      ...(target && typeof target === 'object' ? [normalizeEntity(target)] : []),
      ...state
        .bindings(`upload:${stableId(principal.actorId, request_id)}`, sha256(bytes))
        .filter((row) => entityKey(row.entity) === entityKey(selected))
        .map((row) => row.entity),
    ];
    const legacyDigests = legacyEntities.map((target) =>
      stableId(filename, media_type, sha256(bytes), target, question_id ?? null),
    );
    const previous = state.receipt(receiptId, digest, {
      legacyDigests: questionContext || documentOrigin ? [] : legacyDigests,
    });
    if (previous && !previous.pending)
      return {
        source: core.inspectSource({
          source_id: previous.source.source_id,
          revision: previous.source.revision,
          entity: INTAKE_ENTITY,
        }).source,
        job: jobs.getJob(previous.job_id),
      };
    if (
      !previous &&
      !acceptedInterview &&
      question_id &&
      !allQuestions(selected).questions.some((q) => q.id === question_id)
    )
      throw new KnowledgeError(
        'QUESTION_NOT_OPEN',
        'Select a current question for supplemental material',
      );
    state.reserveReceipt(receiptId, digest);
    const source_id = `upload:${stableId(principal.actorId, request_id)}`;
    const revision = sha256(bytes);
    const result = await core.ingestAsset(
      {
        source_id,
        revision,
        enterprise_id: principal.enterpriseId,
        entity: INTAKE_ENTITY,
        filename,
        media_type,
        bytes,
        source_kind: 'upload',
        ...(documentOrigin ? { document_origin: documentOrigin } : {}),
      },
      { analyze: false },
    );
    guard();
    state.saveCatalog({
      ...result.source,
      origin: 'upload',
      ...(questionContext
        ? { question_context: questionContext, question_context_entity_key: entityKey(selected) }
        : {}),
    });
    if (target) {
      core.assignSource({ source_id, revision, entity: selected });
      state.bind({ source_id, revision, entity: selected });
    }
    const args = {
      source_id,
      revision,
      ...(target
        ? {
            entity:
              state
                .bindings(source_id, revision)
                .find((row) => entityKey(row.entity) === entityKey(selected))?.entity ?? selected,
          }
        : {}),
      ...(question_id ? { question_id } : {}),
    };
    const job = jobs.enqueue({
      kind: 'analyze',
      args,
      idempotencyKey: `upload:${stableId(principal.actorId, request_id)}`,
    });
    state.saveReceipt(receiptId, digest, { source: result.source, job_id: job.id });
    if (target)
      state.message({
        entity: selected,
        role: 'user',
        text: `补充资料：${filename}`,
        question_id,
        id: stableId(receiptId, 'message'),
        kind: 'upload',
      });
    return { source: result.source, job };
  }
  function assignSource({
    source_id,
    revision,
    entity: input,
    classification_id,
    segment_ids = null,
  }) {
    const target = entity(input);
    const existing = state
      .bindings(source_id, revision)
      .find((row) => entityKey(row.entity) === entityKey(target));
    if (existing && segment_ids === null) segment_ids = existing.segment_ids ?? null;
    if (
      existing &&
      stableId([...(existing.segment_ids ?? [])].sort()) !==
        stableId([...(segment_ids ?? [])].sort())
    )
      throw new KnowledgeError(
        'SEGMENT_SCOPE_LOCKED',
        'An assigned source scope is immutable; retire it and upload a new source to change its scope',
      );
    if (segment_ids !== null) {
      const details = core.inspectSource({
        entity: existing ? target : INTAKE_ENTITY,
        source_id,
        revision: String(revision),
        includeSegments: true,
      });
      if (
        !Array.isArray(segment_ids) ||
        !segment_ids.length ||
        segment_ids.length > 1000 ||
        new Set(segment_ids).size !== segment_ids.length ||
        segment_ids.some((id) => !details.parsed?.segments.some((row) => row.id === id))
      )
        throw new KnowledgeError(
          'INVALID_SEGMENT_SCOPE',
          'Select existing unique segments before assigning',
        );
    }
    core.assignSource({ source_id, revision: String(revision), entity: target });
    const binding = state.bind({ source_id, revision, entity: target, segment_ids });
    const classification = classification_id
      ? state.classification(classification_id)
      : state
          .listClassifications()
          .find((row) => row.source_id === source_id && row.revision === String(revision));
    if (classification)
      state.saveClassification({ ...classification, status: 'resolved', entity: target });
    const job = jobs.enqueue({
      kind: 'analyze',
      args: { source_id, revision: String(revision), entity: binding.entity },
      idempotencyKey: `assignment:${stableId(source_id, String(revision), entityKey(target))}`,
    });
    if (['failed', 'cancelled'].includes(job.status)) jobs.retry(job.id);
    refreshPlan();
    return { job: jobs.getJob(job.id) };
  }
  function resolveClassification({ id, entity: input, segment_ids }) {
    const item = state.classification(id);
    if (!item || item.status === 'obsolete')
      throw new KnowledgeError('CLASSIFICATION_NOT_FOUND', 'Select a current classification');
    const target = normalizeEntity(input);
    // New identities are registered only by this authenticated operator action.
    if (!state.getEntity(entityKey(target)))
      state.putEntity({
        entity: target,
        aliases:
          item.suggested_entities.find((row) => entityKey(row.entity) === entityKey(target))
            ?.aliases ?? [],
      });
    return assignSource({ ...item, entity: target, classification_id: id, segment_ids });
  }
  async function analyze(args) {
    try {
      return await analyzeCycle(args);
    } finally {
      guard();
      // A built-in source uses at most 20 visual and 30 extraction calls.
      // Flush each source so long learn/sync jobs do not exceed the 100-call window.
      if (provider?.getMetrics) state.saveMetrics(provider.getMetrics());
    }
  }
  async function analyzeCycle({
    source_id,
    revision,
    entity: input,
    reparse = false,
    question_id,
  }) {
    guard();
    ensureFreshMemory();
    const targets = input
      ? [entity(input)]
      : state.bindings(source_id, revision).map((row) => row.entity);
    if (!targets.length) {
      const { source, parsed } = await core.parseSourceOnly({
        source_id,
        revision,
        entity: INTAKE_ENTITY,
        reparse,
      });
      guard();
      const classification = classifySource({ source, parsed, entities: state.listEntities() });
      state.saveClassification(classification);
      if (!classification.entity) {
        refreshPlan();
        return { status: 'needs_classification', source_id, revision };
      }
      core.assignSource({ source_id, revision, entity: classification.entity });
      state.bind({
        source_id,
        revision,
        entity: classification.entity,
        method: 'recognized_identifier',
        evidence: classification.candidates[0].evidence,
      });
      state.saveClassification({ ...classification, status: 'resolved' });
      targets.push(classification.entity);
    }
    const rows = [];
    for (const target of targets) {
      guard();
      const scope = state
        .bindings(source_id, revision)
        .find((row) => entityKey(row.entity) === entityKey(target))?.segment_ids;
      const outcome = await core.analyzeSource({
        source_id,
        revision,
        entity: target,
        reparse,
        segment_ids: scope,
        question_context:
          state.catalog(source_id)?.question_context_entity_key === entityKey(target)
            ? state.catalog(source_id).question_context
            : undefined,
      });
      guard();
      if (provider?.getMetrics) state.saveMetrics(provider.getMetrics());
      rows.push({ entity: target, status: outcome.status });
      if (question_id && outcome.status === 'analyzed') {
        const question = allQuestions(target).questions.find((row) => row.id === question_id);
        if (question?.reason === 'processor_or_material')
          core.linkSupplement({
            entity: target,
            question_id,
            replacement_source_id: source_id,
            replacement_revision: revision,
            reason: '用户将此资料作为该来源问题的补充材料上传。',
          });
      }
    }
    refreshPlan();
    return {
      status: rows.every((row) => row.status === 'analyzed') ? 'analyzed' : 'needs_attention',
      source_id,
      revision,
      rows,
    };
  }
  function ensureFreshMemory() {
    if (!syncing && libraryStatus().status !== 'ready')
      core.suspendLibrarySources({
        reason: 'Library freshness must be reverified before using remote memory',
      });
  }
  async function sync(options) {
    if (syncing) throw new KnowledgeError('SYNC_RUNNING', 'This unit is already synchronizing');
    syncing = true;
    try {
      return await syncCycle(options);
    } finally {
      syncing = false;
    }
  }
  async function syncCycle({ progress = () => {} } = {}) {
    if (!library)
      throw new KnowledgeError(
        'LIBRARY_NOT_CONFIGURED',
        'Configure the authenticated enterprise library',
      );
    let documents;
    try {
      documents = await core.listLibraryDocuments();
      guard();
      if (documents.length > 1000)
        throw new KnowledgeError(
          'LIBRARY_SOURCE_LIMIT',
          'Split libraries larger than 1000 documents across units',
        );
      core.reconcileLibrarySources({ documents });
    } catch (error) {
      guard();
      core.suspendLibrarySources({
        reason: 'Library authorization or complete listing could not be verified',
      });
      state.setMeta('library', {
        ...state.meta('library'),
        status: 'unavailable',
        error_code: safeCode(error),
        checked_at: nowISO(),
      });
      refreshPlan();
      throw error;
    }
    guard();
    state.setMeta('library', { ...state.meta('library'), status: 'syncing', checked_at: nowISO() });
    const live = new Map(documents.map((row) => [row.source_id, row]));
    for (const row of state.listCatalog().filter((row) => row.source_id.startsWith('library:')))
      if (!live.has(row.source_id) || live.get(row.source_id).revision !== row.revision)
        state.saveCatalog({ ...row, active: false, lifecycle: 'withdrawn' });
    for (const row of state.listClassifications())
      if (
        row.source_id.startsWith('library:') &&
        (!live.has(row.source_id) || live.get(row.source_id).revision !== row.revision)
      )
        state.saveClassification({ ...row, status: 'obsolete' });
    const staged = [];
    const errors = [];
    for (const document of documents) {
      guard();
      progress({
        phase: 'read',
        completed: staged.length + errors.length,
        total: documents.length,
      });
      try {
        const result = await core.ingestLibraryDocument(
          {
            documentId: document.document_id,
            version: Number(document.revision),
            entity: INTAKE_ENTITY,
          },
          { analyze: false },
        );
        guard();
        state.saveCatalog({ ...document, ...result.source, origin: 'library' });
        if (result.source.active) staged.push(result.source);
      } catch (error) {
        guard();
        errors.push({ source_id: document.source_id, code: safeCode(error) });
        // A read failure may be access revocation, not a transient parser problem.
        core.suspendLibrarySources({ reason: 'An exact source read could not be authorized' });
        state.setMeta('library', {
          ...state.meta('library'),
          status: 'unavailable',
          error_code: safeCode(error),
          checked_at: nowISO(),
        });
        refreshPlan();
        throw error;
      }
    }
    let processed = 0;
    for (const source of staged) {
      guard();
      progress({ phase: 'learn', completed: processed++, total: staged.length });
      const bindings = state.bindings(source.source_id, source.revision);
      const done =
        bindings.length &&
        bindings.every((binding) =>
          core
            .getSourceProgress({ entity: binding.entity })
            .some(
              (row) =>
                row.source_id === source.source_id &&
                row.revision === source.revision &&
                row.active &&
                row.status === 'analyzed',
            ),
        );
      if (done) continue;
      try {
        await analyze({ source_id: source.source_id, revision: source.revision });
      } catch (error) {
        guard();
        errors.push({ source_id: source.source_id, code: safeCode(error) });
      }
    }
    // Verify the entire catalogue again after awaited processing before declaring freshness.
    try {
      const latest = await core.listLibraryDocuments();
      guard();
      core.reconcileLibrarySources({ documents: latest });
      const fingerprint = (rows) =>
        stableId(
          rows
            .map((row) => [
              row.source_id,
              row.revision,
              row.document_revision,
              row.review_state,
              row.has_file,
              row.has_inline_text,
            ])
            .sort(),
        );
      if (fingerprint(latest) !== fingerprint(documents))
        throw new KnowledgeError(
          'LIBRARY_CHANGED',
          'The library changed during this cycle; retry synchronization',
        );
    } catch (error) {
      guard();
      core.suspendLibrarySources({ reason: 'The final library freshness check failed' });
      state.setMeta('library', {
        ...state.meta('library'),
        status: 'unavailable',
        error_code: safeCode(error),
        checked_at: nowISO(),
      });
      refreshPlan();
      throw error;
    }
    state.setMeta('library', {
      status: 'ready',
      last_sync_at: new Date(now()).toISOString(),
      checked_at: nowISO(),
      document_count: documents.length,
    });
    const plan = refreshPlan();
    return {
      status: errors.length ? 'needs_attention' : 'synced',
      documents: documents.length,
      processed,
      errors: errors.slice(0, 100),
      plan_items: plan.items.length,
    };
  }
  async function learn(args = {}, options = {}) {
    ensureFreshMemory();
    const targets = args.entity ? [entity(args.entity)] : state.listEntities();
    const rows = [];
    for (const target of targets)
      for (const source of core
        .getSourceProgress({ entity: target })
        .filter(
          (row) =>
            row.active &&
            row.source_kind !== 'user-answer' &&
            (args.force === true || row.status !== 'analyzed'),
        )) {
        guard();
        options.progress?.({ phase: 'learn', entity: target, source_id: source.source_id });
        try {
          rows.push(await analyze({ ...source, entity: target, reparse: args.reparse === true }));
        } catch (error) {
          guard();
          rows.push({ source_id: source.source_id, code: safeCode(error) });
        }
      }
    const plan = refreshPlan();
    return {
      status:
        rows.some((row) => row.code || row.status !== 'analyzed') || plan.items.length
          ? 'needs_attention'
          : 'learned',
      processed: rows.length,
      errors: rows.filter((row) => row.code).slice(0, 100),
      plan_items: plan.items.length,
    };
  }
  function answer(input) {
    const target = entity(input.entity);
    const receiptId = `answer:${principal.actorId}:${requireText(input.request_id, 'request_id', 200)}`;
    const digest = stableId(
      target,
      input.question_id,
      input.answer,
      input.reason ?? '',
      input.replace ?? false,
    );
    const previous = state.receipt(receiptId, digest);
    if (previous) return previous;
    const result = core.answerQuestion({ ...input, entity: target });
    state.message({
      entity: target,
      role: 'user',
      text: input.answer,
      question_id: input.question_id,
      id: stableId('answer', principal.actorId, input.request_id),
      kind: 'answer',
    });
    refreshPlan();
    return state.saveReceipt(receiptId, digest, result);
  }
  function review(input) {
    const result = core.reviewFact({ ...input, entity: entity(input.entity) });
    refreshPlan();
    return result;
  }
  function retire(input) {
    const result = core.retireSource(input);
    for (const row of state.listClassifications())
      if (
        row.source_id === input.source_id &&
        (input.revision == null || row.revision === String(input.revision))
      )
        state.saveClassification({ ...row, status: 'obsolete' });
    refreshPlan();
    return result;
  }
  function overview() {
    const entities = state.listEntities();
    const snapshots = entities.map((target) => knowledge(target));
    const facts = snapshots.flatMap((row) => row.facts).filter((row) => !row.stale);
    const counts = jobs.counts();
    return {
      entity_count: entities.length,
      source_count: sourceRows().length,
      candidate_count: facts.filter((row) => row.status === 'candidate').length,
      confirmed_count: facts.filter((row) => row.status === 'confirmed').length,
      open_questions: snapshots.reduce((sum, row) => sum + row.total_open, 0),
      unassigned_count: state.listClassifications().filter((row) => row.status === 'pending')
        .length,
      jobs: {
        queued: counts.queued + counts.retry_wait,
        running: counts.running,
        failed: counts.failed,
      },
      library: libraryStatus(),
    };
  }
  const graph = openKnowledgeGraph({
    databasePath,
    enterpriseId: principal.enterpriseId,
    actorId: principal.actorId,
    writeGuard,
    resolveEntity: entity,
    getKnowledge: knowledge,
    listEntities: state.listEntities,
    now,
  });
  const interview = createInterviewAgent({
    databasePath,
    principal,
    writeGuard,
    now,
    resolveEntity: entity,
    getKnowledge: knowledge,
    getQuestions: allQuestions,
    getMemory: (target) => ({
      ...knowledge(target).learning,
      registered_aliases: state.getEntity(entityKey(target))?.aliases ?? [],
    }),
    getJob: jobs.getJob,
    ingestAnswer: ({
      entity: target,
      text,
      request_id,
      question_id,
      session_id,
      question_context,
    }) =>
      upload(
        {
          filename: `interview-${session_id}.txt`,
          media_type: 'text/plain',
          base64: Buffer.from(text).toString('base64'),
          entity: target,
          request_id,
          question_id,
        },
        { acceptedInterview: true, questionContext: question_context },
      ),
  });
  async function diagnose({ verifyCapabilities = false } = {}) {
    if (typeof verifyCapabilities !== 'boolean')
      throw new KnowledgeError('INVALID_INPUT', 'verifyCapabilities must be boolean');
    const checkedLibrary = library
      ? {
          listDocuments: async () => {
            const documents = await core.listLibraryDocuments();
            guard();
            core.reconcileLibrarySources({ documents });
            return documents;
          },
        }
      : undefined;
    const report = await probeProcessors({
      provider,
      parserOptions,
      library: checkedLibrary,
      verifyCapabilities,
    });
    guard();
    if (
      library &&
      report.processors.some((row) => row.capability === 'library' && row.reachable === false)
    ) {
      core.suspendLibrarySources({ reason: 'The explicit library diagnostic failed' });
      state.setMeta('library', {
        ...state.meta('library'),
        status: 'unavailable',
        error_code: 'LIBRARY_PROBE_FAILED',
        checked_at: nowISO(),
      });
    }
    state.setMeta('diagnostics', report);
    return report;
  }
  async function evaluate(args = {}, options = {}) {
    const report = await runEvaluation({
      mode: args.mode ?? 'fixture',
      provider,
      parserOptions,
      ...options,
      writeGuard,
    });
    guard();
    state.setMeta('evaluation', report);
    return report;
  }
  async function executeJob(job, options) {
    try {
      if (job.kind === 'sync') return await sync(options);
      if (job.kind === 'analyze') return await analyze(job.args);
      if (job.kind === 'learn') return await learn(job.args, options);
      if (job.kind === 'diagnose') return await diagnose(job.args);
      if (job.kind === 'evaluate') return await evaluate(job.args, options);
      throw new KnowledgeError('UNKNOWN_JOB', 'Unknown job kind');
    } finally {
      guard();
      if (provider?.getMetrics) state.saveMetrics(provider.getMetrics());
    }
  }
  return {
    graph,
    graphPredicates: () => structuredClone(GRAPH_PREDICATES),
    interview,
    profiles: listKnowledgeProfiles,
    diagnostics: () => ({
      report: state.meta('diagnostics') ?? null,
      metrics: state.metrics(),
    }),
    evaluation: () => state.meta('evaluation') ?? null,
    diagnose,
    evaluate,
    importLegacyEntities,
    registerEntity,
    knowledge,
    consumerKnowledge,
    questions,
    upload,
    assignSource,
    resolveClassification,
    inspectSource,
    sourceRows,
    sync,
    learn,
    analyze,
    answer,
    review,
    retire,
    overview,
    refreshPlan,
    classifications: () => state.listClassifications(),
    entities: () =>
      state.listEntities().map((target) => {
        const row = knowledge(target);
        return {
          ...target,
          ready: row.ready,
          question_count: row.total_open,
          fact_count: row.facts.filter((fact) => !fact.stale).length,
        };
      }),
    conversation: (input) => ({ items: state.messages(entity(input)), ...questions(input) }),
    plan: () =>
      buildLearningPlan({
        classifications: state.listClassifications(),
        entities: state.listEntities(),
        questionsFor: allQuestions,
        library: libraryStatus(),
      }),
    defer: (input) => {
      const result = core.deferQuestion({ ...input, entity: entity(input.entity) });
      refreshPlan();
      return result;
    },
    resume: (input) => {
      const result = core.resumeField({ ...input, entity: entity(input.entity) });
      refreshPlan();
      return result;
    },
    supplement: (input) => {
      const result = core.linkSupplement({ ...input, entity: entity(input.entity) });
      refreshPlan();
      return result;
    },
    capabilities: () => ({
      extract: Boolean(provider?.extract),
      transcribe: Boolean(provider?.transcribe || parserOptions.transcribe),
      vision: Boolean(provider?.describeImage || parserOptions.describeImage),
      page_vision: Boolean(provider?.describePage || parserOptions.describePage),
      library: Boolean(library),
    }),
    audit: () => ({
      core: core.audit(),
      unit: state.audit(),
      graph: graph.audit(),
      jobs: jobs.listEvents(),
    }),
    executeJob,
    close: () => {
      interview.close();
      graph.close();
      state.close();
      core.close();
    },
  };
}
