import { spawn } from 'node:child_process';
import { extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeDocumentOrigin } from './contracts.mjs';

export const PARSE_LIMITS = Object.freeze({
  inputBytes: 25 * 1024 * 1024,
  textCharacters: 250_000,
  pdfPages: 80,
  pdfSubprocessMilliseconds: 155_000,
  imagePixels: 25_000_000,
  expandedZipBytes: 100 * 1024 * 1024,
  subprocessMilliseconds: 60_000,
  subprocessOutputBytes: 4 * 1024 * 1024,
  pageVisionPages: 20,
  pageRenderBytes: 2 * 1024 * 1024,
  pageVisionCharacters: 20_000,
});

export class ParseError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ParseError';
    this.code = code;
  }
}

const SCRIPT = fileURLToPath(new URL('./parse_document.py', import.meta.url));
const TEXT_EXTENSIONS = new Set(['.txt', '.md', '.markdown', '.json', '.csv', '.tsv']);
const AUDIO_EXTENSIONS = new Set([
  '.wav',
  '.mp3',
  '.m4a',
  '.aac',
  '.ogg',
  '.oga',
  '.opus',
  '.flac',
  '.webm',
]);
const IMAGE_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.tif',
  '.tiff',
  '.bmp',
  '.gif',
]);
const TEXT_TYPES = new Set([
  'text/plain',
  'text/markdown',
  'text/csv',
  'text/tab-separated-values',
  'application/json',
]);
const DOCX_TYPE = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

function emptyResult() {
  return { status: 'ready', segments: [], warnings: [], missing_processors: [] };
}

function characterCount(text) {
  let count = 0;
  const iterator = text[Symbol.iterator]();
  while (!iterator.next().done) {
    count += 1;
    if (count > PARSE_LIMITS.textCharacters) break;
  }
  return count;
}

function missing(processor, message) {
  return {
    status: 'needs_processor',
    segments: [],
    warnings: [{ code: 'PROCESSOR_UNAVAILABLE', message }],
    missing_processors: [processor],
  };
}

function validateAsset(asset) {
  if (
    !asset ||
    typeof asset.filename !== 'string' ||
    !asset.filename.trim() ||
    asset.filename.length > 512
  ) {
    throw new ParseError('INVALID_FILENAME', 'A filename of at most 512 characters is required.');
  }
  if (!(asset.bytes instanceof Uint8Array)) {
    throw new ParseError('INVALID_BYTES', 'Asset bytes must be a Buffer or Uint8Array.');
  }
  if (asset.bytes.byteLength === 0)
    throw new ParseError('EMPTY_ASSET', 'The source file is empty.');
  if (asset.bytes.byteLength > PARSE_LIMITS.inputBytes) {
    throw new ParseError('INPUT_TOO_LARGE', `Input exceeds ${PARSE_LIMITS.inputBytes} bytes.`);
  }
  if (asset.media_type != null && typeof asset.media_type !== 'string') {
    throw new ParseError('INVALID_MEDIA_TYPE', 'media_type must be a string.');
  }
  return {
    filename: asset.filename,
    media_type: (asset.media_type || '').split(';', 1)[0].trim().toLowerCase(),
    bytes: Buffer.from(asset.bytes.buffer, asset.bytes.byteOffset, asset.bytes.byteLength),
    ...(asset.document_origin !== undefined
      ? { document_origin: normalizeDocumentOrigin(asset.document_origin) }
      : {}),
  };
}

function assetKind(asset) {
  const extension = extname(asset.filename).toLowerCase();
  if (asset.media_type === 'application/pdf' || extension === '.pdf') return 'pdf';
  if (asset.media_type === DOCX_TYPE || extension === '.docx') return 'docx';
  if (asset.media_type === XLSX_TYPE || extension === '.xlsx') return 'xlsx';
  if (
    IMAGE_EXTENSIONS.has(extension) ||
    /^image\/(png|jpeg|webp|tiff|bmp|gif)$/.test(asset.media_type)
  )
    return 'image';
  if (asset.media_type.startsWith('audio/') || AUDIO_EXTENSIONS.has(extension)) return 'audio';
  if (TEXT_EXTENSIONS.has(extension) || TEXT_TYPES.has(asset.media_type)) return 'text';
  return 'unsupported';
}

function textResult(asset) {
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(asset.bytes);
  } catch {
    throw new ParseError(
      'INVALID_UTF8',
      'Text must be UTF-8; convert this source before importing it.',
    );
  }
  if (text.includes('\0'))
    throw new ParseError(
      'BINARY_TEXT',
      'Text contains NUL bytes and cannot be imported as plain text.',
    );
  if (characterCount(text) > PARSE_LIMITS.textCharacters) {
    throw new ParseError(
      'TEXT_LIMIT',
      `Extracted text exceeds ${PARSE_LIMITS.textCharacters} characters; split the source.`,
    );
  }
  if (
    asset.media_type === 'application/json' ||
    extname(asset.filename).toLowerCase() === '.json'
  ) {
    try {
      JSON.parse(text);
    } catch {
      throw new ParseError('INVALID_JSON', 'The JSON source is not valid JSON.');
    }
  }
  const result = emptyResult();
  const lines = text.split(/\r\n|\n|\r/);
  for (let start = 0; start < lines.length; start += 80) {
    const block = lines.slice(start, start + 80).join('\n');
    if (!block.trim()) continue;
    result.segments.push({
      id: `l${start + 1}-${Math.min(start + 80, lines.length)}`,
      text: block,
      locator: {
        kind: 'lines',
        start_line: start + 1,
        end_line: Math.min(start + 80, lines.length),
      },
      method: 'provided-text',
    });
  }
  if (!result.segments.length) {
    result.status = 'partial';
    result.warnings.push({
      code: 'NO_TEXT',
      message: 'The source contains no non-whitespace text.',
    });
  }
  return result;
}

function runDocumentParser(asset, kind, options) {
  const executable = options.python || process.env.CODEX_PRIMARY_RUNTIME_PYTHON || 'python3';
  if (typeof executable !== 'string' || !executable)
    throw new ParseError('INVALID_PYTHON', 'python must be an executable name or path.');
  const language = options.ocrLanguage ?? 'eng';
  if (
    typeof language !== 'string' ||
    !/^[A-Za-z0-9_]+(?:\+[A-Za-z0-9_]+)*$/.test(language) ||
    language.length > 80
  ) {
    throw new ParseError(
      'INVALID_OCR_LANGUAGE',
      'OCR languages must be Tesseract language codes joined by +.',
    );
  }
  const budget =
    kind === 'pdf-page'
      ? Math.max(1, Math.min(30_000, options._budgetMs ?? 30_000))
      : kind === 'pdf'
        ? PARSE_LIMITS.pdfSubprocessMilliseconds
        : PARSE_LIMITS.subprocessMilliseconds;
  const arguments_ = [SCRIPT, '--format', kind, '--ocr-language', language];
  if (kind === 'pdf-page') arguments_.push('--page', String(options._page));
  return new Promise((resolve, reject) => {
    const child = spawn(executable, arguments_, {
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: { ...process.env, OMP_THREAD_LIMIT: '1' },
      detached: process.platform !== 'win32',
    });
    let finished = false;
    let outputBytes = 0;
    let errorBytes = 0;
    const output = [];
    const errors = [];
    const stop = () => {
      // Terminate the OCR child as well if the outer document budget expires.
      if (process.platform !== 'win32' && child.pid) {
        try {
          process.kill(-child.pid, 'SIGKILL');
          return;
        } catch {
          /* The process may already have exited. */
        }
      }
      child.kill('SIGKILL');
    };
    const finish = (error, result) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(result);
    };
    const timer = setTimeout(() => {
      stop();
      finish(
        new ParseError(
          'PARSER_TIMEOUT',
          `Document parsing exceeded ${budget} ms; split the source.`,
        ),
      );
    }, budget);
    timer.unref();
    child.on('error', (error) => {
      if (error.code === 'ENOENT') {
        finish(
          null,
          missing(
            'python',
            'Python is unavailable; install the document parser requirements and configure python.',
          ),
        );
      } else
        finish(
          new ParseError(
            'PARSER_START_FAILED',
            `Could not start the document parser: ${error.message}`,
          ),
        );
    });
    child.stdout.on('data', (chunk) => {
      outputBytes += chunk.length;
      if (outputBytes > PARSE_LIMITS.subprocessOutputBytes) {
        stop();
        finish(
          new ParseError(
            'PARSER_OUTPUT_LIMIT',
            'Document parser output exceeded its byte limit; split the source.',
          ),
        );
      } else output.push(chunk);
    });
    child.stderr.on('data', (chunk) => {
      errorBytes += chunk.length;
      if (errorBytes <= 16_384) errors.push(chunk);
    });
    // A parser can reject its input before consuming stdin. Its structured result
    // remains authoritative in that case, rather than an incidental EPIPE.
    child.stdin.on('error', (error) => {
      if (error.code !== 'EPIPE' && !finished) {
        stop();
        finish(
          new ParseError(
            'PARSER_INPUT_FAILED',
            `Could not pass bytes to the parser: ${error.message}`,
          ),
        );
      }
    });
    child.on('close', (code) => {
      if (finished) return;
      let result;
      try {
        result = JSON.parse(Buffer.concat(output).toString('utf8'));
      } catch {
        const detail = Buffer.concat(errors).toString('utf8').trim().slice(0, 1000);
        finish(
          new ParseError(
            'PARSER_FAILED',
            `Document parser returned no valid result (exit ${code}).${detail ? ` ${detail}` : ''}`,
          ),
        );
        return;
      }
      if (result.error) {
        finish(
          new ParseError(
            result.error.code || 'PARSER_FAILED',
            result.error.message || 'Document parsing failed.',
          ),
        );
      } else if (
        code !== 0 ||
        !Array.isArray(result.segments) ||
        !Array.isArray(result.warnings) ||
        !Array.isArray(result.missing_processors)
      ) {
        finish(new ParseError('PARSER_FAILED', 'Document parser returned an invalid result.'));
      } else finish(null, result);
    });
    child.stdin.end(asset.bytes);
  });
}

async function invokeHook(hook, asset, processor, milliseconds = 120_000) {
  let timer;
  const controller = new AbortController();
  try {
    return await Promise.race([
      Promise.resolve().then(() => hook({ ...asset, signal: controller.signal })),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new ParseError('PROCESSOR_TIMEOUT', `${processor} exceeded its time budget.`));
        }, milliseconds);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function checkedText(value, processor) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new ParseError('INVALID_PROCESSOR_OUTPUT', `${processor} returned no non-empty text.`);
  }
  if (characterCount(value) > PARSE_LIMITS.textCharacters) {
    throw new ParseError(
      'TEXT_LIMIT',
      `${processor} returned more than ${PARSE_LIMITS.textCharacters} characters.`,
    );
  }
  return value;
}

function processorHints(options) {
  const result = {};
  if (options.language != null) {
    if (
      typeof options.language !== 'string' ||
      !options.language.trim() ||
      options.language.length > 80
    )
      throw new ParseError(
        'INVALID_LANGUAGE',
        'language must be a nonempty host-configured hint of at most 80 characters.',
      );
    result.language = options.language;
  }
  if (options.glossary != null) {
    if (
      !Array.isArray(options.glossary) ||
      options.glossary.length > 100 ||
      options.glossary.some((term) => typeof term !== 'string' || !term.trim() || term.length > 100)
    )
      throw new ParseError(
        'INVALID_GLOSSARY',
        'glossary must contain at most 100 nonempty terms of at most 100 characters.',
      );
    result.glossary = [...options.glossary];
  }
  return result;
}

async function transcribeAsset(asset, transcribe) {
  if (typeof transcribe !== 'function') {
    return missing(
      'transcription',
      'An audio transcription provider is required; no transcript was generated.',
    );
  }
  const result = emptyResult();
  let response;
  try {
    response = await invokeHook(transcribe, asset, 'Transcription');
  } catch {
    result.status = 'needs_processor';
    result.missing_processors.push('transcription');
    result.warnings.push({
      code: 'TRANSCRIPTION_FAILED',
      message: 'Transcription failed or timed out; check the configured processor.',
    });
    return result;
  }
  const entries =
    Array.isArray(response?.segments) && response.segments.length
      ? response.segments
      : [{ text: typeof response === 'string' ? response : response?.text }];
  if (entries.length > 10_000)
    throw new ParseError('SEGMENT_LIMIT', 'Transcription returned more than 10,000 segments.');
  let characters = 0;
  let hasUntimed = false;
  for (const [index, entry] of entries.entries()) {
    const text = checkedText(entry?.text, 'Transcription');
    characters += characterCount(text);
    if (characters > PARSE_LIMITS.textCharacters)
      throw new ParseError('TEXT_LIMIT', 'The full transcript exceeds the extracted text limit.');
    const locator = { kind: 'audio' };
    if (entry.start_ms != null || entry.end_ms != null) {
      if (
        !Number.isFinite(entry.start_ms) ||
        !Number.isFinite(entry.end_ms) ||
        entry.start_ms < 0 ||
        entry.end_ms <= entry.start_ms
      ) {
        throw new ParseError(
          'INVALID_TRANSCRIPT_TIME',
          'Transcript timestamps must include finite, increasing start_ms and end_ms.',
        );
      }
      locator.start_ms = entry.start_ms;
      locator.end_ms = entry.end_ms;
    } else hasUntimed = true;
    const structure = { kind: 'audio', region_id: `audio:a${index + 1}` };
    if (entry.speaker != null) {
      if (typeof entry.speaker !== 'string' || !entry.speaker.trim() || entry.speaker.length > 100)
        throw new ParseError(
          'INVALID_SPEAKER',
          'Returned speaker labels must be nonempty strings of at most 100 characters.',
        );
      locator.speaker = entry.speaker;
      structure.speaker = entry.speaker;
    }
    result.segments.push({
      id: `a${index + 1}`,
      text,
      locator,
      method: 'transcription',
      structure,
    });
  }
  if (hasUntimed) {
    result.warnings.push({
      code: 'TRANSCRIPT_UNTIMED',
      message:
        'The provider returned text without timestamps; evidence links can identify only the whole recording.',
    });
  }
  return result;
}

async function addImageDescription(asset, result, describeImage) {
  if (
    result.missing_processors.some((processor) => processor === 'python' || processor === 'pillow')
  ) {
    result.warnings.push({
      code: 'IMAGE_VALIDATION_REQUIRED',
      message:
        'Visual interpretation was deferred because local image dimensions and format could not be validated.',
    });
    return result;
  }
  if (typeof describeImage !== 'function') {
    result.missing_processors.push('image_vision');
    result.warnings.push({
      code: 'IMAGE_VISION_UNAVAILABLE',
      message:
        'Only visible text was processed. A vision provider is required to interpret visual content.',
    });
    result.status = result.segments.length ? 'partial' : 'needs_processor';
    return result;
  }
  try {
    const response = await invokeHook(describeImage, asset, 'Image vision');
    const text = checkedText(
      typeof response === 'string' ? response : response?.text,
      'Image vision',
    );
    const characters =
      result.segments.reduce((sum, segment) => sum + characterCount(segment.text), 0) +
      characterCount(text);
    if (characters > PARSE_LIMITS.textCharacters)
      throw new ParseError(
        'TEXT_LIMIT',
        'OCR and vision output together exceed the extracted text limit.',
      );
    result.segments.push({ id: 'vision1', text, locator: { kind: 'image' }, method: 'vision' });
    const ocrFailed = result.warnings.some((warning) =>
      [
        'OCR_TIMEOUT',
        'OCR_OUTPUT_LIMIT',
        'OCR_FAILED',
        'OCR_INVALID_UTF8',
        'PROCESSOR_START_FAILED',
      ].includes(warning.code),
    );
    result.status = result.missing_processors.length || ocrFailed ? 'partial' : 'ready';
  } catch (error) {
    if (
      error instanceof ParseError &&
      ['TEXT_LIMIT', 'INVALID_PROCESSOR_OUTPUT'].includes(error.code)
    )
      throw error;
    result.missing_processors.push('image_vision');
    result.warnings.push({
      code: 'IMAGE_VISION_FAILED',
      message: 'Image interpretation failed or timed out; check the configured processor.',
    });
    result.status = result.segments.length ? 'partial' : 'needs_processor';
  }
  return result;
}

function pageVisionOptions(options) {
  const pages = options.pageVisionMaxPages ?? 8;
  const budget = options.pageVisionBudgetMs ?? 120_000;
  if (!Number.isInteger(pages) || pages < 0 || pages > PARSE_LIMITS.pageVisionPages)
    throw new ParseError(
      'INVALID_PAGE_VISION_LIMIT',
      `pageVisionMaxPages must be between 0 and ${PARSE_LIMITS.pageVisionPages}.`,
    );
  if (!Number.isInteger(budget) || budget < 1000 || budget > 180_000)
    throw new ParseError('INVALID_PAGE_VISION_BUDGET', 'pageVisionBudgetMs must be 1–180 seconds.');
  return { pages, budget };
}

function visualObservation(response) {
  let text = checkedText(typeof response === 'string' ? response : response?.text, 'Page vision');
  const observations = [];
  const uncertainties = [];
  if (response?.observations != null) {
    if (!Array.isArray(response.observations) || response.observations.length > 50)
      throw new ParseError(
        'INVALID_PROCESSOR_OUTPUT',
        'Page vision must return at most 50 observations.',
      );
    for (const item of response.observations) {
      if (
        !['visible_text', 'visual_observation', 'table', 'diagram', 'uncertainty'].includes(
          item?.kind,
        ) ||
        typeof item.text !== 'string' ||
        !item.text.trim() ||
        item.text.length > 2000
      )
        throw new ParseError(
          'INVALID_PROCESSOR_OUTPUT',
          'Page vision returned an invalid bounded observation.',
        );
      observations.push({ kind: item.kind, text: item.text });
      if (!text.includes(item.text)) text += `\n${item.text}`;
    }
  }
  if (response?.uncertainties != null) {
    if (
      !Array.isArray(response.uncertainties) ||
      response.uncertainties.length > 20 ||
      response.uncertainties.some(
        (item) => typeof item !== 'string' || !item.trim() || item.length > 1000,
      )
    )
      throw new ParseError(
        'INVALID_PROCESSOR_OUTPUT',
        'Page vision returned invalid uncertainty notes.',
      );
    uncertainties.push(...response.uncertainties);
  }
  if (characterCount(text) > PARSE_LIMITS.pageVisionCharacters)
    throw new ParseError(
      'TEXT_LIMIT',
      `Page vision exceeds ${PARSE_LIMITS.pageVisionCharacters} characters per page.`,
    );
  return { text, observations, uncertainties };
}

async function addPageDescriptions(asset, result, options) {
  const limits = pageVisionOptions(options);
  const pages = (result.pages ?? []).filter((page) => page.needs_visual_review);
  if (!pages.length) return result;
  const describePage = options.describePage ?? options.describeImage;
  const deadline = Date.now() + limits.budget;
  let attempted = 0;
  let incomplete = false;
  for (const page of pages) {
    if (typeof describePage !== 'function') {
      page.visual_status = 'unavailable';
      incomplete = true;
      continue;
    }
    if (attempted >= limits.pages || Date.now() >= deadline) {
      page.visual_status = 'skipped_budget';
      incomplete = true;
      result.warnings.push({
        code: 'PAGE_VISION_BUDGET',
        message: `Page ${page.page}: visual review was skipped because the page or time budget was exhausted; supply a smaller excerpt.`,
      });
      continue;
    }
    attempted += 1;
    try {
      const rendered = await runDocumentParser(asset, 'pdf-page', {
        ...options,
        _page: page.page,
        _budgetMs: Math.min(30_000, deadline - Date.now()),
      });
      const render = rendered.render;
      if (
        !render ||
        render.page !== page.page ||
        render.media_type !== 'image/png' ||
        typeof render.base64 !== 'string' ||
        render.base64.length > Math.ceil((PARSE_LIMITS.pageRenderBytes * 4) / 3) + 4
      )
        throw new ParseError(
          'PDF_RENDER_FAILED',
          'The PDF page renderer did not return a bounded image.',
        );
      const bytes = Buffer.from(render.base64, 'base64');
      if (!bytes.length || bytes.length > PARSE_LIMITS.pageRenderBytes)
        throw new ParseError('PDF_RENDER_LIMIT', 'The rendered page image exceeds its byte limit.');
      if (Date.now() >= deadline)
        throw new ParseError('PROCESSOR_TIMEOUT', 'Page review exceeded its time budget.');
      const sourceText = result.segments
        .filter((segment) => page.text_segment_ids.includes(segment.id))
        .map((segment) => segment.text)
        .join('\n');
      const response = await invokeHook(
        describePage,
        {
          filename: asset.filename,
          media_type: 'image/png',
          bytes,
          page: page.page,
          text: sourceText,
          ...processorHints(options),
        },
        'Page vision',
        Math.min(120_000, deadline - Date.now()),
      );
      const observation = visualObservation(response);
      const characters =
        result.segments.reduce((sum, segment) => sum + characterCount(segment.text), 0) +
        characterCount(observation.text);
      if (characters > PARSE_LIMITS.textCharacters)
        throw new ParseError(
          'TEXT_LIMIT',
          'Page text and visual observations exceed the extracted text limit.',
        );
      result.segments.push({
        id: `p${page.page}-vision`,
        text: observation.text,
        locator: { kind: 'page', page: page.page },
        method: 'vision',
        structure: {
          kind: 'page',
          region_id: page.region_id,
          page: page.page,
          text_segment_ids: [...page.text_segment_ids],
          observations: observation.observations,
          uncertainties: observation.uncertainties,
          rendered_width: render.width,
          rendered_height: render.height,
        },
      });
      page.visual_status = observation.uncertainties.length
        ? 'observed_with_uncertainty'
        : 'observed';
      result.warnings = result.warnings.filter(
        (warning) =>
          !(
            warning.code === 'PDF_IMAGES_NOT_OCRD' &&
            warning.message.startsWith(`Page ${page.page}:`)
          ),
      );
      result.warnings.push({
        code: 'PAGE_VISION_UNVERIFIED',
        message: `Page ${page.page}: visual observations are model output, not verified specifications; fine print, complex tables and diagrams may require a clearer source.`,
      });
      if (observation.uncertainties.length) {
        incomplete = true;
        result.warnings.push({
          code: 'PAGE_VISION_UNCERTAIN',
          message: `Page ${page.page}: the visual processor reported ${observation.uncertainties.length} unresolved observations.`,
        });
      }
    } catch (error) {
      if (
        error instanceof ParseError &&
        ['TEXT_LIMIT', 'INVALID_PROCESSOR_OUTPUT'].includes(error.code)
      )
        throw error;
      page.visual_status = 'failed';
      incomplete = true;
      result.warnings.push({
        code: 'PAGE_VISION_FAILED',
        message: `Page ${page.page}: visual review failed or timed out; the extracted text and original page remain available.`,
      });
    }
  }
  if (typeof describePage !== 'function') {
    if (!result.missing_processors.includes('page_vision'))
      result.missing_processors.push('page_vision');
    result.warnings.push({
      code: 'PAGE_VISION_UNAVAILABLE',
      message: `Visual review is unavailable for PDF pages ${pages.map((page) => page.page).join(', ')}. OCR and embedded text do not establish the meaning of images or diagrams.`,
    });
  }
  // Retain all non-visual parser failures even when a model can describe the page.
  const nonVisualIncomplete =
    result.status !== 'ready' &&
    result.warnings.some(
      (warning) =>
        ![
          'PDF_IMAGES_NOT_OCRD',
          'OCR_UNVERIFIED',
          'PAGE_VISION_UNVERIFIED',
          'PAGE_STRUCTURE_LIMIT',
        ].includes(warning.code),
    );
  result.status =
    incomplete || result.missing_processors.length || nonVisualIncomplete
      ? result.segments.length
        ? 'partial'
        : 'needs_processor'
      : 'ready';
  return result;
}

/**
 * Extract source content with locators. Missing processors never fabricate text.
 * Hooks receive original bytes. Transcription timestamps use milliseconds.
 * Hard limits and corrupt inputs throw ParseError; unavailable processors are
 * returned explicitly so the agent can request a usable source or setup.
 */
export async function parseAsset(input, options = {}) {
  const asset = validateAsset(input);
  const hints = processorHints(options);
  const kind = assetKind(asset);
  if (asset.document_origin && kind !== 'pdf')
    throw new ParseError('INVALID_DOCUMENT_ORIGIN', 'Only PDF excerpts have page provenance.');
  if (kind === 'pdf') pageVisionOptions(options);
  if (kind === 'text') return textResult(asset);
  if (kind === 'audio') return transcribeAsset({ ...asset, ...hints }, options.transcribe);
  if (kind === 'unsupported') {
    return missing(
      'format_converter',
      'This format is unsupported. Supply UTF-8 text, PDF, DOCX, XLSX, a raster image, or a supported audio recording.',
    );
  }
  const result = await runDocumentParser(asset, kind, options);
  if (kind === 'pdf')
    return originalPageLocations(
      await addPageDescriptions(asset, result, options),
      asset.document_origin,
    );
  return kind === 'image'
    ? addImageDescription(
        { ...asset, media_type: result.media_type ?? asset.media_type, ...hints },
        result,
        options.describeImage,
      )
    : result;
}

// Rendering always uses excerpt-local page numbers. Remap only after all local
// processors finish, so persisted evidence and segment scopes cite the original.
function originalPageLocations(result, origin) {
  if (!origin) return result;
  const count = origin.end_page - origin.start_page + 1;
  if (
    result.pages &&
    (result.pages.length !== count || result.pages.some((page, index) => page.page !== index + 1))
  )
    throw new ParseError('PDF_ORIGIN_PAGE_MISMATCH', 'Excerpt page count differs from its origin');
  const pageNumber = (page) => {
    if (!Number.isSafeInteger(page) || page < 1 || page > count)
      throw new ParseError('PDF_ORIGIN_PAGE_MISMATCH', 'Excerpt contains an invalid page locator');
    return page + origin.start_page - 1;
  };
  const segmentId = (id) =>
    String(id).replace(/^p([0-9]+)(?=-|$)/, (_, page) => `p${pageNumber(Number(page))}`);
  const region = (value) => {
    if (!value) return value;
    const local = value.page;
    return {
      ...value,
      page: pageNumber(local),
      excerpt_page: local,
      region_id: `page:${pageNumber(local)}`,
      ...(value.text_segment_ids
        ? { text_segment_ids: value.text_segment_ids.map(segmentId) }
        : {}),
    };
  };
  return {
    ...result,
    document_origin: origin,
    ...(result.pages ? { pages: result.pages.map(region) } : {}),
    segments: result.segments.map((segment) => ({
      ...segment,
      id: segmentId(segment.id),
      locator: {
        ...segment.locator,
        page: pageNumber(segment.locator.page),
        excerpt_page: segment.locator.page,
      },
      ...(segment.structure ? { structure: region(segment.structure) } : {}),
    })),
    warnings: result.warnings.map((warning) => ({
      ...warning,
      message:
        warning.code === 'PAGE_VISION_UNAVAILABLE'
          ? `Visual review is unavailable for original PDF pages ${(result.pages ?? [])
              .filter((page) => page.visual_status === 'unavailable')
              .map((page) => pageNumber(page.page))
              .join(
                ', ',
              )}. OCR and embedded text do not establish the meaning of images or diagrams.`
          : warning.message.replace(
              /^Page ([0-9]+):/,
              (_, page) => `Page ${pageNumber(Number(page))} (excerpt page ${page}):`,
            ),
    })),
  };
}
