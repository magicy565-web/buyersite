import { verifyBrochure, readBrochurePart } from '../agent/brochure.mjs';
import { KnowledgeError, normalizeDocumentOrigin, stableId } from '../agent/contracts.mjs';

/** Private host import. Local paths and original-page claims are never HTTP inputs. */
export async function importBrochure({ unit, directory, python, signal, onProgress } = {}) {
  if (typeof unit?.upload !== 'function')
    throw new KnowledgeError('UNIT_REQUIRED', 'An authenticated host unit is required');
  const brochure = await verifyBrochure({ directory, python, signal });
  const receipts = [];
  for (let index = 0; index < brochure.manifest.parts.length; index++) {
    if (signal?.aborted)
      throw new KnowledgeError('ABORTED', 'Import stopped; repeat it to resume queued parts');
    const asset = await readBrochurePart({ brochure, index });
    if (signal?.aborted)
      throw new KnowledgeError('ABORTED', 'Import stopped; repeat it to resume queued parts');
    const origin = normalizeDocumentOrigin(asset.document_origin);
    const result = await unit.upload(
      {
        filename: asset.filename,
        media_type: asset.media_type,
        base64: asset.bytes.toString('base64'),
        request_id: `brochure:${stableId(origin, brochure.manifest.parts[index].sha256)}`,
      },
      { documentOrigin: origin },
    );
    const receipt = {
      start_page: origin.start_page,
      end_page: origin.end_page,
      source_id: result.source.source_id,
      revision: result.source.revision,
      job_id: result.job?.id ?? null,
      job_status: result.job?.status ?? 'missing',
      source_active: result.source.active !== false,
      lifecycle: result.source.lifecycle,
    };
    receipts.push(receipt);
    if (onProgress)
      await onProgress({ completed: index + 1, total: brochure.manifest.parts.length, ...receipt });
  }
  const allImported = receipts.every((part) => part.source_active);
  const needsAttention =
    !allImported ||
    receipts.some((part) => ['failed', 'cancelled', 'missing'].includes(part.job_status));
  return {
    schema_version: '1.0',
    original: brochure.manifest.original,
    parts: receipts,
    status: needsAttention ? 'requires_attention' : 'imported_for_classification',
    // Queuing every page establishes intake coverage, not understanding or approval.
    all_parts_imported: allImported,
    requires_entity_assignment: true,
    requires_confirmation: true,
  };
}

/** Recompute coverage from current source and parser state, not a saved success label. */
export async function brochureStatus({ unit, directory, python, signal } = {}) {
  if (typeof unit?.sourceRows !== 'function' || typeof unit?.inspectSource !== 'function')
    throw new KnowledgeError('UNIT_REQUIRED', 'An authenticated host unit is required');
  const brochure = await verifyBrochure({ directory, python, signal });
  const { original } = brochure.manifest;
  const sources = unit.sourceRows();
  const textPages = new Set();
  const parsedPages = new Set();
  const pendingVisual = new Set();
  const parts = brochure.manifest.parts.map((part) => {
    const origin = normalizeDocumentOrigin({
      ...original,
      start_page: part.start_page,
      end_page: part.end_page,
    });
    const source = sources.find(
      (row) =>
        row.sha256 === part.sha256 &&
        stableId(row.document_origin ?? null) === stableId(origin) &&
        row.active !== false,
    );
    if (!source)
      return {
        start_page: part.start_page,
        end_page: part.end_page,
        status: 'not_imported_or_withdrawn',
      };
    const details = unit.inspectSource({ source_id: source.source_id, revision: source.revision });
    const parsed = details.parsed;
    const inRange = (page) =>
      Number.isInteger(page) && page >= part.start_page && page <= part.end_page;
    for (const page of parsed?.pages ?? []) {
      if (!inRange(page.page)) continue;
      parsedPages.add(page.page);
      if (page.needs_visual_review && page.visual_status !== 'observed')
        pendingVisual.add(page.page);
    }
    for (const segment of parsed?.segments ?? [])
      if (
        segment.locator?.kind === 'page' &&
        inRange(segment.locator.page) &&
        segment.text.trim() &&
        segment.method !== 'vision'
      )
        textPages.add(segment.locator.page);
    return {
      start_page: part.start_page,
      end_page: part.end_page,
      source_id: source.source_id,
      revision: source.revision,
      status: parsed?.status ?? 'queued',
      source_status: source.status,
      assigned: Boolean(source.entities?.length),
      missing_processors: parsed?.missing_processors ?? [],
      warnings: parsed?.warnings ?? [],
    };
  });
  const missingText = Array.from({ length: original.pages }, (_, index) => index + 1).filter(
    (page) => !textPages.has(page),
  );
  return {
    schema_version: '1.0',
    original,
    original_snapshot_verified: true,
    all_parts_imported: parts.every((part) => part.source_id),
    all_pages_inspected: parsedPages.size === original.pages,
    pages_inspected: parsedPages.size,
    pages_with_text: textPages.size,
    pages_missing_text: missingText,
    visual_review_pending_pages: [...pendingVisual].sort((a, b) => a - b),
    failed_parts: parts.filter((part) => part.status === 'failed').length,
    unassigned_parts: parts.filter((part) => part.source_id && !part.assigned).length,
    requires_confirmation: true,
    parts,
  };
}
