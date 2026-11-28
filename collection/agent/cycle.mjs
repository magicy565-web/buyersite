import { KnowledgeError, entityKey, normalizeEntity } from './contracts.mjs';

const DOCUMENT_ID = /^doc_[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const MAX_BINDINGS = 20;
const FATAL_CODES = new Set([
  'TENANT_MISMATCH',
  'LIBRARY_SCOPE_MISMATCH',
  'LIBRARY_AUTH_REQUIRED',
  'LIBRARY_REDIRECT_BLOCKED',
  'LIBRARY_NOT_CONFIGURED',
]);

function safeCode(error, fallback) {
  return typeof error?.code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(error.code)
    ? error.code
    : fallback;
}

function validateManifest(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args))
    throw new KnowledgeError('INVALID_CYCLE', 'A trusted library cycle manifest is required');
  const { bindings, mode = 'plan', questionLimit = 10, reparseIncomplete = false } = args;
  if (
    !['plan', 'run'].includes(mode) ||
    !Array.isArray(bindings) ||
    bindings.length < 1 ||
    bindings.length > MAX_BINDINGS ||
    !Number.isInteger(questionLimit) ||
    questionLimit < 1 ||
    questionLimit > 100 ||
    typeof reparseIncomplete !== 'boolean'
  )
    throw new KnowledgeError(
      'INVALID_CYCLE',
      'Use 1–20 bindings, plan/run mode and a question limit of 1–100',
    );
  const seen = new Set();
  const labels = new Map();
  const entries = bindings.map((binding) => {
    if (
      !binding ||
      typeof binding.documentId !== 'string' ||
      !DOCUMENT_ID.test(binding.documentId) ||
      Object.hasOwn(binding, 'version')
    )
      throw new KnowledgeError(
        'INVALID_CYCLE_BINDING',
        'Bind an exact library document ID to an entity; the current version is selected by the library',
      );
    const entity = normalizeEntity(binding.entity);
    const key = entityKey(entity);
    const identity = JSON.stringify([binding.documentId, key]);
    if (seen.has(identity) || (labels.has(key) && labels.get(key) !== entity.label))
      throw new KnowledgeError(
        'DUPLICATE_CYCLE_BINDING',
        'Duplicate bindings or inconsistent entity labels are not allowed',
      );
    seen.add(identity);
    labels.set(key, entity.label);
    return { documentId: binding.documentId, entity, key };
  });
  return { entries, mode, questionLimit, reparseIncomplete };
}

async function snapshot(agent) {
  const listing = await agent.listLibraryDocuments();
  if (!Array.isArray(listing) || listing.length > 10_000)
    throw new KnowledgeError(
      'INVALID_CYCLE_LISTING',
      'Expected a bounded authenticated library listing',
    );
  const result = new Map();
  for (const document of listing) {
    if (
      typeof document?.document_id !== 'string' ||
      !DOCUMENT_ID.test(document.document_id) ||
      document.source_id !== 'library:' + document.document_id ||
      typeof document.revision !== 'string' ||
      !/^[1-9][0-9]*$/.test(document.revision) ||
      !Number.isSafeInteger(Number(document.revision)) ||
      !Number.isSafeInteger(document.document_revision) ||
      document.document_revision < 1 ||
      result.has(document.document_id)
    )
      throw new KnowledgeError(
        'INVALID_CYCLE_LISTING',
        'Invalid or duplicate library version metadata',
      );
    result.set(document.document_id, document);
  }
  return result;
}

function sameVersion(left, right) {
  return Boolean(
    left &&
    right &&
    left.revision === right.revision &&
    left.document_revision === right.document_revision &&
    left.review_state === right.review_state,
  );
}

async function checkListing(agent) {
  try {
    const documents = await snapshot(agent);
    agent.reconcileLibrarySources({ documents: [...documents.values()] });
    return { documents, error_code: null };
  } catch (error) {
    const error_code = safeCode(error, 'LIBRARY_LIST_FAILED');
    agent.suspendLibrarySources({ reason: error_code });
    return { documents: null, error_code };
  }
}

/** Trusted operator orchestration. The host supplies a guarded worker lease when scheduled. */
export async function runLibraryCycle(agent, args) {
  const { entries, mode, questionLimit, reparseIncomplete } = validateManifest(args);
  let first;
  try {
    first = await snapshot(agent);
  } catch (error) {
    if (mode === 'run')
      agent.suspendLibrarySources({ reason: safeCode(error, 'LIBRARY_LIST_FAILED') });
    throw error;
  }
  const groups = new Map();
  const rows = entries.map(({ documentId, entity, key }) => {
    const selected = first.get(documentId);
    const row = {
      document_id: documentId,
      entity,
      source_id: 'library:' + documentId,
      revision: selected?.revision ?? null,
      status: selected ? 'planned' : 'unavailable',
      error_code: selected ? null : 'LIBRARY_DOCUMENT_UNAVAILABLE',
    };
    if (!groups.has(key))
      groups.set(key, { entity, rows: [], blocked: false, unmanaged_sources: [] });
    groups.get(key).rows.push(row);
    return row;
  });
  const unassigned_document_count =
    first.size - new Set(rows.filter((row) => row.revision).map((row) => row.document_id)).size;
  if (mode === 'plan') return { mode, ready: false, unassigned_document_count, rows };
  try {
    agent.reconcileLibrarySources({ documents: [...first.values()] });
  } catch (error) {
    agent.suspendLibrarySources({ reason: safeCode(error, 'LIBRARY_SNAPSHOT_FAILED') });
    throw error;
  }

  // Read and commit every selected exact version before any semantic extraction.
  // This retires old local versions before they can teach another source.
  let fatal = null;
  for (const row of rows) {
    if (row.status !== 'planned') continue;
    if (fatal) {
      row.status = 'blocked';
      row.error_code = fatal;
      continue;
    }
    try {
      const result = await agent.ingestLibraryDocument(
        { documentId: row.document_id, version: Number(row.revision), entity: row.entity },
        { analyze: false },
      );
      if (
        result?.status !== 'received' ||
        !result.source?.active ||
        result.source.source_id !== row.source_id ||
        result.source.revision !== row.revision
      ) {
        row.status = 'historical_or_changed';
        row.error_code = 'LIBRARY_SOURCE_CHANGED';
      } else {
        row.status = 'received';
      }
    } catch (error) {
      row.status = 'read_failed';
      row.error_code = safeCode(error, 'LIBRARY_READ_FAILED');
      if (FATAL_CODES.has(row.error_code)) fatal = row.error_code;
    }
  }
  const beforeAnalysis = await checkListing(agent);
  for (const group of groups.values()) {
    const progress = agent.getSourceProgress({ entity: group.entity });
    const expected = new Map(group.rows.map((row) => [row.source_id, row.revision]));
    group.unmanaged_sources = progress
      .filter(
        (item) =>
          !['retired', 'superseded'].includes(item.lifecycle) &&
          item.source_id.startsWith('library:') &&
          (!expected.has(item.source_id) || expected.get(item.source_id) !== item.revision),
      )
      .map(({ source_id, revision }) => ({ source_id, revision }));
    group.blocked = Boolean(
      fatal ||
      !beforeAnalysis.documents ||
      group.unmanaged_sources.length ||
      group.rows.some(
        (row) =>
          row.status !== 'received' ||
          !sameVersion(
            first.get(row.document_id),
            beforeAnalysis.documents?.get(row.document_id),
          ) ||
          !progress.some(
            (item) =>
              item.active && item.source_id === row.source_id && item.revision === row.revision,
          ),
      ),
    );
    for (const row of group.rows) {
      if (row.status !== 'received') continue;
      if (group.blocked) {
        row.status = 'blocked';
        row.error_code = fatal || beforeAnalysis.error_code || 'CYCLE_SCOPE_OR_VERSION_CHANGED';
        continue;
      }
      const previous = progress.find(
        (item) => item.active && item.source_id === row.source_id && item.revision === row.revision,
      );
      if (previous.status === 'analyzed') {
        row.status = 'already_analyzed';
        continue;
      }
      try {
        const result = await agent.analyzeSource({
          source_id: row.source_id,
          revision: row.revision,
          entity: row.entity,
          reparse: reparseIncomplete,
        });
        if (
          ![
            'analyzed',
            'partially_analyzed',
            'needs_material_or_processor',
            'needs_semantic_provider',
          ].includes(result?.status)
        )
          throw new KnowledgeError(
            'INVALID_ANALYSIS_STATUS',
            'The core returned an unexpected analysis status',
          );
        row.status = result.status;
      } catch (error) {
        row.status = 'analysis_failed';
        row.error_code = safeCode(error, 'ANALYSIS_FAILED');
      }
    }
  }

  // Do not present a ready result or current questions from a changed/unknown listing.
  const after = await checkListing(agent);
  const entities = [];
  for (const group of groups.values()) {
    const fresh = Boolean(
      after.documents &&
      group.rows.every((row) =>
        sameVersion(first.get(row.document_id), after.documents.get(row.document_id)),
      ),
    );
    const available = !group.blocked && fresh;
    const assessment = available
      ? agent.getNextQuestions({ entity: group.entity, limit: questionLimit })
      : null;
    const processed = group.rows.every((row) =>
      ['analyzed', 'already_analyzed'].includes(row.status),
    );
    const ready = Boolean(available && processed && assessment?.ready);
    entities.push({
      entity: group.entity,
      status: !available
        ? 'blocked'
        : ready
          ? 'ready'
          : processed
            ? 'waiting_for_review'
            : 'needs_attention',
      ready,
      knowledge_available: available,
      freshness: !after.documents
        ? 'unknown'
        : fresh
          ? 'listing_unchanged'
          : 'changed_or_unavailable',
      unmanaged_sources: group.unmanaged_sources,
      questions: assessment?.questions ?? [],
      total_open: assessment?.total_open ?? null,
      summary: assessment?.summary ?? null,
    });
  }
  return {
    mode,
    ready: entities.every((entity) => entity.ready),
    unassigned_document_count,
    listing_error_code: after.error_code || beforeAnalysis.error_code,
    rows,
    entities,
  };
}
