import {
  KnowledgeError,
  entityKey,
  fieldName,
  normalizeEntity,
  requireText,
  sha256,
  stableId,
  validateExtraction,
} from './contracts.mjs';
import { openKnowledgeStore } from './store.mjs';
import { ParseError, parseAsset } from './parse.mjs';
import { assessGaps, buildLearningContext } from './goals.mjs';

export function createInformationAgent({
  databasePath,
  principal,
  library,
  provider,
  parserOptions = {},
  requirements,
  learningHints,
  writeGuard,
}) {
  const store = openKnowledgeStore({
    path: databasePath,
    enterpriseId: principal?.enterpriseId,
    actorId: principal?.actorId,
    writeGuard,
  });
  const scopedFacts = (entity) => store.listFacts(entity).filter((fact) => !fact.stale);
  const requirementsFor = (entity) =>
    typeof requirements === 'function' ? requirements(entity) : requirements;
  const learningContext = (entity) =>
    buildLearningContext({
      entity,
      facts: scopedFacts(entity),
      corrections: store.corrections(entity),
    });

  async function parseSourceOnly({ source_id, revision, entity: inputEntity, reparse = false }) {
    const entity = normalizeEntity(inputEntity);
    if (typeof reparse !== 'boolean')
      throw new KnowledgeError('INVALID_INPUT', 'reparse must be boolean');
    store.assertWrite();
    store.assertLink(source_id, revision, entity);
    store.assertCurrent(source_id, revision);
    const source = store.source(source_id, revision, { includeBytes: true });
    let parsed = !reparse && store.latestParse(source_id, revision);
    const transcribe = provider?.transcribe ?? parserOptions.transcribe;
    const describeImage = provider?.describeImage ?? parserOptions.describeImage;
    const describePage = provider?.describePage ?? parserOptions.describePage ?? describeImage;
    // Retry missing remote processors when configured, retaining ready parses.
    // Local OCR/language changes still use the explicit reparse option.
    const processorAvailable =
      ['partial', 'needs_processor'].includes(parsed?.status) &&
      ((parsed.missing_processors?.includes('transcription') && typeof transcribe === 'function') ||
        (parsed.missing_processors?.includes('image_vision') &&
          typeof describeImage === 'function') ||
        (parsed.missing_processors?.includes('page_vision') && typeof describePage === 'function'));
    if (!parsed || parsed.status === 'failed' || processorAvailable) {
      let result;
      try {
        result = await parseAsset(source, {
          ...parserOptions,
          transcribe,
          describeImage,
          describePage,
        });
      } catch (error) {
        result = {
          status: 'failed',
          segments: [],
          missing_processors: [],
          warnings: [
            {
              code: error.code || 'PARSE_FAILED',
              message:
                error instanceof ParseError && error.code !== 'PARSER_FAILED'
                  ? error.message
                  : 'Source could not be parsed; inspect the file or parser configuration.',
            },
          ],
        };
      }
      parsed = store.transaction(() => {
        store.assertCurrent(source_id, revision, source.generation);
        return store.saveParse(source_id, revision, result);
      });
    }
    store.assertWrite();
    const current = store.assertCurrent(source_id, revision, source.generation);
    return { source: current, parsed };
  }

  async function analyzeSource({
    source_id,
    revision,
    entity: inputEntity,
    reparse = false,
    segment_ids,
    question_context,
  }) {
    const entity = normalizeEntity(inputEntity);
    const { source, parsed } = await parseSourceOnly({ source_id, revision, entity, reparse });
    // A parser/provider may await while another process revokes or supersedes its input.
    store.assertWrite();
    store.assertCurrent(source_id, revision, source.generation);
    const previous = store.getAnalysis(source_id, revision, entity);
    const scope = segment_ids ?? previous?.segment_scope ?? null;
    if (
      scope !== null &&
      (!Array.isArray(scope) ||
        !scope.length ||
        scope.length > 10000 ||
        scope.some(
          (id) => typeof id !== 'string' || !parsed.segments.some((row) => row.id === id),
        ) ||
        new Set(scope).size !== scope.length)
    )
      throw new KnowledgeError('INVALID_SEGMENT_SCOPE', 'Select existing, unique source segments');
    if (
      previous &&
      stableId([...(scope ?? [])].sort()) !== stableId([...(previous.segment_scope ?? [])].sort())
    )
      throw new KnowledgeError(
        'SEGMENT_SCOPE_LOCKED',
        'A learned source scope is immutable; retire it and upload a new source to change its scope',
      );
    const selectedParse = scope
      ? { ...parsed, segments: parsed.segments.filter((row) => scope.includes(row.id)) }
      : parsed;
    // A different first analysis can finish while this provider call awaits.
    // Recheck the durable scope inside every commit, including failure commits.
    const assertScope = () => {
      const current = store.getAnalysis(source_id, revision, entity);
      if (
        current &&
        stableId([...(current.segment_scope ?? [])].sort()) !== stableId([...(scope ?? [])].sort())
      )
        throw new KnowledgeError(
          'SEGMENT_SCOPE_LOCKED',
          'Another analysis committed a different source scope',
        );
    };
    const base = {
      parse_id: parsed.id,
      facts: [],
      questions: [],
      warnings: parsed.warnings ?? [],
      missing_processors: parsed.missing_processors ?? [],
      segment_scope: scope,
    };
    if (!selectedParse.segments.length || !provider?.extract) {
      const status = !selectedParse.segments.length
        ? 'needs_material_or_processor'
        : 'needs_semantic_provider';
      store.transaction(() => {
        store.assertCurrent(source_id, revision, source.generation);
        assertScope();
        store.saveAnalysis(source_id, revision, entity, { ...base, status });
      });
      return {
        status,
        source: store.source(source_id, revision),
        parsed,
        ...getNextQuestions({ entity }),
      };
    }
    const context = learningContext(entity);
    try {
      const raw = await provider.extract({
        entity,
        source: store.source(source_id, revision),
        segments: selectedParse.segments,
        learning: {
          ...context,
          registered_context: learningHints?.(entity) ?? {},
          ...(question_context ? { source_question: question_context } : {}),
        },
        requirements: requirementsFor(entity) ?? assessGaps({ entity, facts: [] }).questions,
      });
      const validated = validateExtraction(raw, { entity, source, parsed: selectedParse });
      const result = store.transaction(() => {
        store.assertCurrent(source_id, revision, source.generation);
        assertScope();
        const facts = validated.facts.map((fact) => store.saveCandidate(entity, fact));
        const status = parsed.status === 'ready' ? 'analyzed' : 'partially_analyzed';
        store.saveAnalysis(source_id, revision, entity, {
          ...base,
          status,
          fact_ids: facts.map((fact) => fact.id),
          questions: validated.questions,
          learning_fact_ids: (context.confirmed_facts ?? []).map((fact) => fact.id),
          learning_correction_count: context.correction_examples?.length ?? 0,
        });
        return { status, facts };
      });
      return {
        ...result,
        source: store.source(source_id, revision),
        ...getNextQuestions({ entity }),
      };
    } catch (error) {
      // Failed work cannot overwrite a newer lifecycle state or a replacement worker's work.
      store.transaction(() => {
        store.assertCurrent(source_id, revision, source.generation);
        assertScope();
        store.saveAnalysis(source_id, revision, entity, {
          ...base,
          status: 'analysis_failed',
          error_code: error.code || 'PROVIDER_FAILED',
        });
      });
      throw error;
    }
  }

  async function ingest(
    asset,
    { analyze = true } = {},
    authorizedRead = false,
    expectedCheckpoint,
  ) {
    const source = store.putSource(asset, { authorizedRead, expectedCheckpoint });
    if (!analyze || !source.active)
      return { status: source.active ? 'received' : 'historical', source };
    return analyzeSource({
      source_id: source.source_id,
      revision: source.revision,
      entity: source.entity,
    });
  }
  async function ingestAsset(asset, options) {
    return ingest(asset, options);
  }
  function suspendOnLibraryError(error) {
    if (
      [
        'LIBRARY_AUTH_REQUIRED',
        'LIBRARY_SCOPE_MISMATCH',
        'LIBRARY_UNAVAILABLE',
        'LIBRARY_SOURCE_CHANGED',
        'LIBRARY_SOURCE_UNAVAILABLE',
        'LIBRARY_VERSION_NOT_FOUND',
        'LIBRARY_REDIRECT_BLOCKED',
        'LIBRARY_INVALID_RESPONSE',
        'TENANT_MISMATCH',
      ].includes(error?.code)
    )
      store.suspendLibrarySources({ reason: error.code });
  }
  async function ingestLibraryDocument(request, options) {
    if (!library?.readDocument)
      throw new KnowledgeError(
        'LIBRARY_NOT_CONFIGURED',
        'Configure the authenticated enterprise library adapter',
      );
    store.assertWrite();
    const sourceId = 'library:' + request?.documentId;
    const checkpoint = store.sourceCheckpoint(sourceId);
    let asset;
    try {
      asset = await library.readDocument(request);
    } catch (error) {
      suspendOnLibraryError(error);
      throw error;
    }
    if (
      asset?.source_id !== sourceId ||
      (request?.version !== undefined && asset.revision !== String(request.version))
    ) {
      const error = new KnowledgeError(
        'LIBRARY_INVALID_RESPONSE',
        'The library returned another source version',
      );
      suspendOnLibraryError(error);
      throw error;
    }
    return ingest(asset, options, true, checkpoint);
  }

  function assessQuestions(inputEntity) {
    const entity = normalizeEntity(inputEntity);
    const requirements = requirementsFor(entity);
    const key = entityKey(entity);
    const facts = scopedFacts(entity);
    const deferrals = store.deferrals(entity);
    const deferred = new Set(deferrals.map((row) => row.field));
    const assessment = assessGaps({ entity, facts, requirements, deferredFields: [...deferred] });
    const questions = [...assessment.questions];
    const requiredFields = new Set(
      (requirements ?? assessGaps({ entity, facts: [] }).questions).map((item) => item.field),
    );
    const optionalFields = [
      ...new Set(
        facts
          .filter(
            (fact) =>
              ['candidate', 'confirmed'].includes(fact.status) && !requiredFields.has(fact.field),
          )
          .map((fact) => fact.field),
      ),
    ];
    let optionalPending = 0;
    for (let offset = 0; offset < optionalFields.length; offset += 64) {
      const optional = assessGaps({
        entity,
        facts,
        deferredFields: [...deferred],
        requirements: optionalFields.slice(offset, offset + 64).map((field) => ({
          field,
          label: field,
          priority: 40,
          question: `请核对「${entity.label}」的 ${field} 信息，并说明适用条件。`,
          why: '补充提取的信息也需要确认，出现矛盾时需要明确采用哪个值。',
          requested_materials: ['支持该信息的原始资料或明确说明'],
        })),
      });
      optionalPending += optional.summary.required - optional.summary.satisfied;
      questions.push(...optional.questions);
    }
    const analyses = store.listAnalyses(entity);
    const supplements = store.supplements(entity);
    let pending = 0;
    for (const source of store
      .listSources(entity)
      .filter(
        (item) =>
          (item.active ||
            ['suspended', 'withdrawn', 'pending_refresh', 'rejected'].includes(item.lifecycle)) &&
          item.source_kind !== 'user-answer',
      )) {
      const analysis = analyses.find(
        (item) => item.source_id === source.source_id && item.revision === source.revision,
      );
      const supplement = supplements.find(
        (item) => item.source_id === source.source_id && item.revision === source.revision,
      );
      const supplemented =
        supplement &&
        analyses.some(
          (item) =>
            item.source_id === supplement.replacement_source_id &&
            item.revision === supplement.replacement_revision &&
            item.status === 'analyzed',
        );
      if (!source.active || ((!analysis || analysis.status !== 'analyzed') && !supplemented)) {
        pending++;
        const field = `$source:${source.source_id}:${source.revision}`;
        if (!deferred.has(field))
          questions.push({
            id: stableId(key, field),
            entity_key: key,
            field,
            reason: source.active ? 'processor_or_material' : 'source_unavailable',
            lifecycle: source.lifecycle,
            priority: 95,
            question: `「${source.filename}」尚未完成信息提取。请补充可读取的文字稿、清晰原文件，或配置并重试对应的解析服务。`,
            why: !source.active
              ? '资料已撤回、失效或访问状态尚未确认；请重新授权读取当前资料。'
              : analysis?.status === 'needs_semantic_provider'
                ? '已读取原文，但尚未配置语义提取模型。'
                : '资料处理未完成，不能据此认定信息齐全。',
            requested_materials: ['可读取的原始文件或文字稿'],
            candidate_ids: [],
            source_id: source.source_id,
            source_revision: source.revision,
            missing_processors: analysis?.missing_processors ?? [],
            warnings: analysis?.warnings ?? [],
            error_code: analysis?.error_code ?? null,
          });
      }
      if (!source.active) continue;
      for (const question of analysis?.questions ?? []) {
        const answered = facts.some(
          (fact) =>
            fact.field === question.field &&
            fact.status === 'confirmed' &&
            fact.reviewed_at >= analysis.analyzed_at,
        );
        if (!answered && !deferred.has(question.field))
          questions.push({
            ...question,
            id: stableId(key, question.field, source.source_id, 'uncertain'),
            entity_key: key,
            reason: 'uncertain',
            priority: 85,
            candidate_ids: [],
            source_id: source.source_id,
            source_revision: source.revision,
          });
      }
    }
    const ordered = questions.sort(
      (a, b) =>
        Number(b.reason === 'conflict') - Number(a.reason === 'conflict') ||
        b.priority - a.priority ||
        a.id.localeCompare(b.id),
    );
    const unique = [...new Map(ordered.map((question) => [question.id, question])).values()];
    return {
      ready: assessment.ready && pending === 0 && optionalPending === 0 && unique.length === 0,
      questions: unique,
      total_open: unique.length,
      deferred: deferrals,
      summary: {
        ...assessment.summary,
        optional_pending: optionalPending,
        pending_sources: pending,
      },
    };
  }

  function getNextQuestions({ entity: inputEntity, limit = 3, offset = 0 }) {
    const entity = normalizeEntity(inputEntity);
    if (!Number.isSafeInteger(offset) || offset < 0)
      throw new KnowledgeError('INVALID_INPUT', 'Question offset must be a nonnegative integer');
    const assessment = assessQuestions(entity);
    const count = Number.isInteger(limit) ? Math.max(1, Math.min(limit, 100)) : 3;
    const facts = new Map(scopedFacts(entity).map((fact) => [fact.id, fact]));
    return {
      ...assessment,
      offset,
      has_more: offset + count < assessment.total_open,
      questions: assessment.questions.slice(offset, offset + count).map((question) => ({
        ...question,
        supporting_evidence: (question.candidate_ids ?? [])
          .flatMap((id) => facts.get(id)?.evidence ?? [])
          .slice(0, 16),
      })),
    };
  }

  function statement({
    entity,
    field,
    value,
    reference,
    request_id,
    reason = '',
    replace = false,
  }) {
    fieldName(field, entity);
    requireText(value, 'answer', 2000);
    requireText(request_id, 'request_id', 200);
    const sourceId = `answer:${stableId(store.actorId, request_id)}`;
    const bytes = Buffer.from(
      JSON.stringify({ entity_key: entityKey(entity), field, value, reference, reason }),
    );
    return store.transaction(() => {
      store.putSource({
        source_id: sourceId,
        revision: '1',
        enterprise_id: store.enterpriseId,
        entity,
        filename: `${sourceId}.txt`,
        media_type: 'text/plain',
        bytes,
        sha256: sha256(bytes),
        source_kind: 'user-answer',
      });
      const parsed =
        store.latestParse(sourceId, '1') ??
        store.saveParse(sourceId, '1', {
          status: 'ready',
          warnings: [],
          missing_processors: [],
          segments: [
            {
              id: 'answer',
              text: value,
              locator: { kind: 'lines', start_line: 1, end_line: value.split('\n').length },
              method: 'user-statement',
            },
          ],
        });
      const validated = validateExtraction(
        {
          facts: [
            { field, value, confidence: 1, evidence: [{ segment_id: 'answer', quote: value }] },
          ],
          questions: [],
        },
        { entity, source: store.source(sourceId, '1'), parsed },
      );
      const fact = store.saveCandidate(entity, validated.facts[0]);
      return store.reviewFact(fact.id, { action: 'confirm', replace, reason });
    });
  }

  function reviewFact({
    entity: inputEntity,
    fact_id,
    action,
    value,
    reason = '',
    request_id,
    replace = false,
  }) {
    const entity = normalizeEntity(inputEntity);
    const fact = store.getFact(fact_id);
    if (fact.entity_key !== entityKey(entity))
      throw new KnowledgeError('FACT_ENTITY_MISMATCH', 'Fact belongs to another entity');
    const reviewed =
      action === 'correct'
        ? statement({
            entity,
            field: fact.field,
            value,
            reference: fact_id,
            request_id,
            reason: requireText(reason, 'correction reason', 2000),
            replace: true,
          })
        : store.reviewFact(fact_id, { action, reason, replace });
    return { fact: reviewed, ...getNextQuestions({ entity }) };
  }

  function answerQuestion({
    entity: inputEntity,
    question_id,
    answer,
    request_id,
    reason = '',
    replace = false,
  }) {
    const entity = normalizeEntity(inputEntity);
    requireText(answer, 'answer', 2000);
    requireText(request_id, 'request_id', 200);
    const sourceId = `answer:${stableId(store.actorId, request_id)}`;
    const previous = store
      .listFacts(entity)
      .find((fact) => fact.evidence.some((ref) => ref.source_id === sourceId));
    if (previous) {
      const record = JSON.parse(
        store.source(sourceId, '1', { includeBytes: true }).bytes.toString('utf8'),
      );
      if (record.value !== answer || record.reference !== question_id || record.reason !== reason)
        throw new KnowledgeError(
          'REQUEST_CONFLICT',
          'This request_id was already used for another answer',
        );
      return { fact: previous, ...getNextQuestions({ entity }) };
    }
    const question = assessQuestions(entity).questions.find((item) => item.id === question_id);
    if (!question)
      throw new KnowledgeError(
        'QUESTION_NOT_OPEN',
        'Question has already been resolved or does not belong to this entity',
      );
    if (
      /^(不知道|不清楚|稍后补|以后再问|暂不提供|不适用|unknown|later|not applicable)$/i.test(
        answer.trim(),
      )
    ) {
      store.setDeferral(entity, question.field, answer.trim());
      return getNextQuestions({ entity });
    }
    if (question.field.startsWith('$source:'))
      throw new KnowledgeError(
        'MATERIAL_REQUIRED',
        'Import supplementary material or retry the parser for this source',
      );
    const fact = statement({
      entity,
      field: question.field,
      value: answer,
      reference: question_id,
      request_id,
      reason,
      replace,
    });
    return { fact, ...getNextQuestions({ entity }) };
  }

  return {
    ingestAsset,
    ingestLibraryDocument,
    analyzeSource,
    parseSourceOnly,
    getNextQuestions,
    listEntities: store.listEntities,
    retireSource: store.retireSource,
    reconcileLibrarySources: store.reconcileLibrarySources,
    suspendLibrarySources: store.suspendLibrarySources,
    assignSource: ({ source_id, revision, entity }) =>
      store.assignSource({ source_id, revision, entity: normalizeEntity(entity) }),
    inspectSource: ({ entity: inputEntity, source_id, revision, includeSegments = false }) => {
      const entity = normalizeEntity(inputEntity);
      if (typeof includeSegments !== 'boolean')
        throw new KnowledgeError('INVALID_INPUT', 'includeSegments must be boolean');
      store.assertLink(source_id, revision, entity);
      const parsed = store.latestParse(source_id, revision);
      const details = parsed ? { ...parsed, segment_count: parsed.segments.length } : null;
      if (details && !includeSegments) delete details.segments;
      return {
        source: store.source(source_id, revision),
        parsed: details,
        analysis: store.getAnalysis(source_id, revision, entity),
      };
    },
    reviewFact,
    answerQuestion,
    listLibraryDocuments: async () => {
      if (!library?.listDocuments)
        throw new KnowledgeError(
          'LIBRARY_NOT_CONFIGURED',
          'Configure the authenticated enterprise library adapter',
        );
      try {
        const documents = await library.listDocuments();
        if (
          !Array.isArray(documents) ||
          documents.some((document) => document?.enterprise_id !== store.enterpriseId)
        )
          throw new KnowledgeError(
            'TENANT_MISMATCH',
            'Library listing does not belong to this enterprise',
          );
        return documents;
      } catch (error) {
        suspendOnLibraryError(error);
        throw error;
      }
    },
    getSourceProgress: ({ entity: inputEntity }) => {
      const entity = normalizeEntity(inputEntity);
      return store.listSources(entity).map((source) => ({
        source_id: source.source_id,
        revision: source.revision,
        active: source.active,
        lifecycle: source.lifecycle,
        lifecycle_reason: source.lifecycle_reason,
        generation: source.generation,
        last_verified_at: source.last_verified_at,
        source_kind: source.source_kind,
        status: store.getAnalysis(source.source_id, source.revision, entity)?.status ?? 'received',
      }));
    },
    getKnowledge: ({ entity: inputEntity }) => {
      const entity = normalizeEntity(inputEntity);
      return {
        entity,
        facts: store.listFacts(entity),
        learning: learningContext(entity),
        sources: store.listSources(entity),
        supplements: store.supplements(entity),
        ...getNextQuestions({ entity }),
      };
    },
    linkSupplement: ({
      entity: inputEntity,
      question_id,
      replacement_source_id,
      replacement_revision,
      reason,
    }) => {
      const entity = normalizeEntity(inputEntity);
      const question = assessQuestions(entity).questions.find(
        (item) => item.id === question_id && item.reason === 'processor_or_material',
      );
      if (!question)
        throw new KnowledgeError('QUESTION_NOT_OPEN', 'Select an open source-processing question');
      store.assertLink(replacement_source_id, replacement_revision, entity);
      const replacement = store
        .listAnalyses(entity)
        .find(
          (item) =>
            item.source_id === replacement_source_id &&
            item.revision === String(replacement_revision),
        );
      if (
        replacement?.status !== 'analyzed' ||
        (replacement_source_id === question.source_id &&
          String(replacement_revision) === question.source_revision)
      )
        throw new KnowledgeError(
          'SUPPLEMENT_NOT_READY',
          'The supplementary source must be distinct, current and successfully analyzed',
        );
      const supplement = store.linkSupplement(
        entity,
        question.source_id,
        question.source_revision,
        replacement_source_id,
        replacement_revision,
        reason,
      );
      return { supplement, ...getNextQuestions({ entity }) };
    },
    deferQuestion: ({ entity, question_id, reason }) => {
      const question = assessQuestions(entity).questions.find((item) => item.id === question_id);
      if (!question) throw new KnowledgeError('QUESTION_NOT_OPEN', 'Question is not open');
      store.setDeferral(entity, question.field, reason);
      return getNextQuestions({ entity });
    },
    resumeField: ({ entity, field }) => {
      store.resumeField(entity, field);
      return getNextQuestions({ entity });
    },
    audit: store.audit,
    close: store.close,
  };
}
