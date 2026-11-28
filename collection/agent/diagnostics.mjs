import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { KnowledgeError } from './contracts.mjs';

const SCRIPT = fileURLToPath(new URL('./parse_document.py', import.meta.url));
const LOCAL_CAPABILITIES = ['pdf', 'docx', 'xlsx', 'image', 'ocr'];

async function localProcessors(options) {
  const python = options.python || process.env.CODEX_PRIMARY_RUNTIME_PYTHON || 'python3';
  const language = options.ocrLanguage ?? 'eng';
  if (
    typeof python !== 'string' ||
    !python ||
    python.length > 4096 ||
    typeof language !== 'string' ||
    language.length > 80 ||
    !/^[A-Za-z0-9_]+(?:\+[A-Za-z0-9_]+)*$/.test(language)
  )
    throw new KnowledgeError(
      'INVALID_PROCESSOR_CONFIG',
      'Configure a Python executable and valid OCR language codes',
    );
  return new Promise((resolve) => {
    execFile(
      python,
      [SCRIPT, '--format', 'diagnostics', '--ocr-language', language],
      {
        timeout: 12_000,
        maxBuffer: 256 * 1024,
        windowsHide: true,
        shell: false,
      },
      (error, output) => {
        const unavailable = () =>
          resolve([
            {
              capability: 'python',
              configured: true,
              reachable: false,
              capability_verified: false,
              verification: 'failed',
              error_code: error?.code === 'ENOENT' ? 'PYTHON_UNAVAILABLE' : 'PARSER_PROBE_FAILED',
            },
            ...LOCAL_CAPABILITIES.map((capability) => ({
              capability,
              configured: false,
              reachable: null,
              capability_verified: false,
              verification: 'not_checked',
            })),
          ]);
        if (error) return unavailable();
        try {
          const result = JSON.parse(output);
          if (
            !Array.isArray(result?.checks) ||
            result.checks.length !== LOCAL_CAPABILITIES.length ||
            result.checks.some(
              (check) =>
                !LOCAL_CAPABILITIES.includes(check.capability) ||
                typeof check.configured !== 'boolean' ||
                typeof check.reachable !== 'boolean' ||
                check.capability_verified !== false,
            )
          )
            return unavailable();
          resolve([
            {
              capability: 'python',
              configured: true,
              reachable: true,
              capability_verified: true,
              verification: 'local_process_probe',
              verification_scope: 'The bundled diagnostic worker executed successfully.',
            },
            ...result.checks.map((check) => ({
              ...check,
              verification_scope:
                check.capability === 'ocr'
                  ? 'Installed OCR languages were queried; recognition accuracy was not tested.'
                  : 'The parser dependency imported successfully when reachable; document extraction was not tested.',
            })),
          ]);
        } catch {
          unavailable();
        }
      },
    );
  });
}

async function boundedProbe(callback, milliseconds) {
  const controller = new AbortController();
  let timer;
  try {
    return await Promise.race([
      Promise.resolve().then(() => callback(controller.signal)),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(
            new KnowledgeError(
              'PROCESSOR_PROBE_TIMEOUT',
              'Processor probe exceeded its time budget',
            ),
          );
        }, milliseconds);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function providerProcessors(provider, verifyCapabilities) {
  const configured = [
    ['extraction', typeof provider?.extract === 'function'],
    [
      'vision',
      typeof provider?.describeImage === 'function' || typeof provider?.describePage === 'function',
    ],
    ['transcription', typeof provider?.transcribe === 'function'],
  ].map(([capability, available]) => ({
    capability,
    configured: available,
    reachable: null,
    capability_verified: false,
    verification: available ? 'not_checked' : 'not_configured',
  }));
  if (typeof provider?.probe !== 'function') return configured;
  try {
    const result = await boundedProbe(
      (signal) => provider.probe({ verifyCapabilities, signal }),
      32_000,
    );
    if (!Array.isArray(result?.capabilities) || result.capabilities.length > 3)
      throw new KnowledgeError('INVALID_PROCESSOR_PROBE', 'Provider diagnostic shape is invalid');
    return configured.map((fallback) => {
      const check = result.capabilities.find((item) => item?.capability === fallback.capability);
      if (
        !check ||
        typeof check.configured !== 'boolean' ||
        typeof check.capability_verified !== 'boolean' ||
        (typeof check.reachable !== 'boolean' && check.reachable !== null)
      )
        return fallback;
      const allowed = {
        capability: fallback.capability,
        configured: check.configured,
        reachable: check.reachable,
        capability_verified: check.capability_verified && check.reachable === true,
      };
      for (const key of ['verification', 'verification_scope', 'model', 'error_code']) {
        if (
          typeof check[key] === 'string' &&
          check[key].length <= (key === 'verification_scope' ? 500 : 100)
        )
          allowed[key] = check[key];
      }
      return allowed;
    });
  } catch {
    return configured.map((check) => ({
      ...check,
      verification: check.configured ? 'failed' : 'not_configured',
      ...(check.configured ? { error_code: 'PROVIDER_PROBE_FAILED' } : {}),
    }));
  }
}

async function libraryProcessor(library) {
  const configured = typeof library?.listDocuments === 'function';
  const result = {
    capability: 'library',
    configured,
    reachable: null,
    capability_verified: false,
    verification: configured ? 'not_checked' : 'not_configured',
  };
  if (!configured) return result;
  try {
    const documents = await boundedProbe((signal) => library.listDocuments({ signal }), 10_000);
    if (!Array.isArray(documents) || documents.length > 10_000)
      throw new Error('invalid inventory');
    return {
      ...result,
      reachable: true,
      capability_verified: true,
      verification: 'library_list_probe',
      document_count: documents.length,
      verification_scope:
        'The scoped document inventory was listed; source downloads and source permissions were not tested.',
    };
  } catch {
    return {
      ...result,
      reachable: false,
      verification: 'failed',
      error_code: 'LIBRARY_PROBE_FAILED',
    };
  }
}

/** Explicit diagnostics only. Metadata reachability is never inference verification. */
export async function probeProcessors({
  provider,
  parserOptions = {},
  library,
  verifyCapabilities = false,
} = {}) {
  if (typeof verifyCapabilities !== 'boolean')
    throw new KnowledgeError('INVALID_PROBE', 'verifyCapabilities must be a boolean');
  const [local, remote, libraryCheck] = await Promise.all([
    localProcessors(parserOptions),
    providerProcessors(provider, verifyCapabilities),
    libraryProcessor(library),
  ]);
  return {
    checked_at: new Date().toISOString(),
    processors: [...local, ...remote, libraryCheck],
    metrics: typeof provider?.getMetrics === 'function' ? provider.getMetrics() : null,
    limitations: [
      'Configured, reachable and capability_verified are separate observations; not_checked is not a failed capability test.',
      'Dependency imports and model metadata do not certify content extraction accuracy.',
      'Synthetic modality probes do not certify customer-document quality, speaker identification, or diagram interpretation.',
      'Costs are estimates only when the host supplies rates and the provider returns compatible usage.',
    ],
  };
}
