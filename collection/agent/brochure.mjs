import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, realpath } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const BROCHURE_LIMITS = Object.freeze({
  originalBytes: 128 * 1024 * 1024,
  partBytes: 25 * 1024 * 1024,
  outputBytes: 512 * 1024 * 1024,
  pages: 1000,
  batchPages: 20,
  manifestBytes: 1024 * 1024,
  subprocessMilliseconds: 180_000,
});

export class BrochureError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'BrochureError';
    this.code = code;
  }
}

const SCRIPT = fileURLToPath(new URL('./brochure_document.py', import.meta.url));
const receipts = new WeakMap();
const CHUNK_BYTES = 1024 * 1024;

function fail(code, message) {
  throw new BrochureError(code, message);
}

function assertSignal(signal) {
  if (signal?.aborted) fail('ABORTED', 'Brochure preparation was cancelled.');
}

function checkedPath(value, name) {
  if (typeof value !== 'string' || !value || value.length > 4096 || value.includes('\0'))
    fail('INVALID_OPTIONS', `${name} must be a local filesystem path.`);
  return resolve(value);
}

function checkedOptions({ python = 'python3', timeoutMs = 120_000, signal } = {}) {
  if (typeof python !== 'string' || !python || python.includes('\0'))
    fail('INVALID_OPTIONS', 'python must name the host Python executable.');
  if (
    !Number.isInteger(timeoutMs) ||
    timeoutMs < 100 ||
    timeoutMs > BROCHURE_LIMITS.subprocessMilliseconds
  )
    fail('INVALID_OPTIONS', 'timeoutMs must be between 100 and 180000.');
  if (signal != null && !(signal instanceof AbortSignal))
    fail('INVALID_OPTIONS', 'signal must be an AbortSignal.');
  assertSignal(signal);
  if (!Number.isInteger(constants.O_NOFOLLOW) || !Number.isInteger(constants.O_DIRECTORY))
    fail('UNSUPPORTED_PLATFORM', 'Secure PDF preparation requires POSIX file descriptors.');
  return { python, timeoutMs, signal };
}

async function canonicalParent(path) {
  const parent = dirname(path);
  if ((await realpath(parent)) !== parent)
    fail('UNSAFE_PATH', 'Symlinks in brochure paths are not accepted.');
}

function identity(info) {
  return `${info.dev}:${info.ino}`;
}

function signature(info) {
  return `${identity(info)}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
}

async function safeDirectory(path, expectedIdentity) {
  await canonicalParent(path);
  const handle = await open(
    path,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  );
  try {
    const info = await handle.stat({ bigint: true });
    const current = await lstat(path, { bigint: true });
    if (
      !info.isDirectory() ||
      identity(info) !== identity(current) ||
      (expectedIdentity && identity(info) !== expectedIdentity)
    )
      fail('DIRECTORY_CHANGED', 'The prepared brochure directory changed.');
    if ((Number(info.mode) & 0o077) !== 0)
      fail(
        'PRIVATE_DIRECTORY_REQUIRED',
        'Prepared brochures require a private directory (mode 0700).',
      );
    return { handle, identity: identity(info) };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

async function safeOriginal(path) {
  await canonicalParent(path);
  const initial = await lstat(path, { bigint: true });
  if (initial.isSymbolicLink()) fail('UNSAFE_PATH', 'Symlinked originals are not accepted.');
  if (!initial.isFile()) fail('INVALID_FILE', 'The original must be a regular file.');
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat({ bigint: true });
    const current = await lstat(path, { bigint: true });
    if (
      !info.isFile() ||
      identity(info) !== identity(current) ||
      identity(info) !== identity(initial)
    )
      fail('INVALID_FILE', 'The original must be a regular file.');
    if (info.size <= 0n || info.size > BigInt(BROCHURE_LIMITS.originalBytes))
      fail('BROCHURE_SIZE_LIMIT', 'The original must contain 1 byte to 128 MiB.');
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}

function freeze(value) {
  if (value && typeof value === 'object') {
    for (const nested of Object.values(value)) freeze(nested);
    Object.freeze(value);
  }
  return value;
}

function receipt(directory, directoryIdentity, manifest) {
  const value = freeze({ directory, manifestPath: join(directory, 'manifest.json'), manifest });
  receipts.set(value, directoryIdentity);
  return value;
}

function runProcessor({ original, directory, config, python, timeoutMs, signal }) {
  assertSignal(signal);
  return new Promise((accept, reject) => {
    const child = spawn(python, [SCRIPT], {
      stdio: ['pipe', 'pipe', 'pipe', original.fd, directory.fd],
      windowsHide: true,
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
    });
    const output = [];
    let bytes = 0;
    let failure;
    const stop = (error) => {
      failure ??= error;
      child.kill('SIGKILL');
    };
    const onAbort = () => stop(new BrochureError('ABORTED', 'Brochure preparation was cancelled.'));
    const timer = setTimeout(
      () =>
        stop(new BrochureError('BROCHURE_TIMEOUT', 'PDF preparation exceeded its time budget.')),
      timeoutMs,
    );
    signal?.addEventListener('abort', onAbort, { once: true });
    // Close the check/listener race without doing filesystem work after abort.
    if (signal?.aborted) onAbort();
    child.stdout.on('data', (chunk) => {
      bytes += chunk.length;
      if (bytes > BROCHURE_LIMITS.manifestBytes + 4096) {
        stop(
          new BrochureError(
            'BROCHURE_OUTPUT_LIMIT',
            'The PDF processor output exceeded its limit.',
          ),
        );
      } else output.push(chunk);
    });
    // Processor stderr is never retained: source paths and content stay private.
    child.stderr.resume();
    child.on('error', () => {
      failure ??= new BrochureError(
        'PROCESSOR_UNAVAILABLE',
        'The host Python processor could not start.',
      );
    });
    child.stdin.on('error', () => {
      failure ??= new BrochureError(
        'BROCHURE_PROCESS_FAILED',
        'The PDF processor closed its input.',
      );
    });
    child.on('close', (code, killedBy) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (failure) return reject(failure);
      let result;
      try {
        result = JSON.parse(Buffer.concat(output).toString('utf8'));
      } catch {
        return reject(
          new BrochureError(
            'BROCHURE_PROCESS_FAILED',
            'The PDF processor returned no valid result.',
          ),
        );
      }
      if (!result?.ok || code !== 0 || killedBy) {
        return reject(
          new BrochureError(
            /^[A-Z][A-Z0-9_]{1,80}$/.test(result?.code) ? result.code : 'BROCHURE_PROCESS_FAILED',
            typeof result?.message === 'string'
              ? result.message
              : 'The PDF processor could not complete the operation.',
          ),
        );
      }
      if (!result.manifest || result.manifest.kind !== 'pdf-brochure')
        return reject(
          new BrochureError(
            'INVALID_MANIFEST',
            'The PDF processor did not return a brochure manifest.',
          ),
        );
      accept(result.manifest);
    });
    child.stdin.end(JSON.stringify({ ...config, timeout_ms: timeoutMs }));
  });
}

function normalizeError(error) {
  if (error instanceof BrochureError) return error;
  if (['ELOOP', 'ENOTDIR'].includes(error?.code))
    return new BrochureError(
      'UNSAFE_PATH',
      'Symlinks and non-directory path components are not accepted.',
    );
  if (error?.code === 'EEXIST')
    return new BrochureError(
      'DESTINATION_EXISTS',
      'Choose a new output directory; existing data is never overwritten.',
    );
  if (error?.code === 'ENOENT')
    return new BrochureError(
      'FILE_NOT_FOUND',
      'The source, prepared files or output parent directory do not exist.',
    );
  return new BrochureError(
    'BROCHURE_IO_FAILED',
    'The host could not safely access the brochure files.',
  );
}

/** Prepare a complete immutable local PDF snapshot and bounded page excerpts.
 *
 * This host-only helper accepts local paths, not user-uploaded provenance claims.
 * A failed or cancelled directory has no usable complete manifest. It is retained
 * privately for the host to remove or inspect; the helper never overwrites it.
 */
export async function prepareBrochure({ path, outputDir, batchPages = 8, ...options } = {}) {
  const settings = checkedOptions(options);
  const source = checkedPath(path, 'path');
  const destination = checkedPath(outputDir, 'outputDir');
  if (!Number.isInteger(batchPages) || batchPages < 1 || batchPages > BROCHURE_LIMITS.batchPages)
    fail('INVALID_OPTIONS', 'batchPages must be between 1 and 20.');
  const filename = basename(source);
  if (filename.length > 256 || /[\\\x00-\x1f\x7f]/.test(filename))
    fail('INVALID_OPTIONS', 'The original filename is invalid.');
  let original;
  let directory;
  try {
    original = await safeOriginal(source);
    await canonicalParent(destination);
    assertSignal(settings.signal);
    await mkdir(destination, { mode: 0o700 });
    directory = await safeDirectory(destination);
    const manifest = await runProcessor({
      original,
      directory: directory.handle,
      config: { mode: 'prepare', filename, batch_pages: batchPages },
      ...settings,
    });
    const current = await lstat(destination, { bigint: true });
    if (identity(current) !== directory.identity)
      fail('DIRECTORY_CHANGED', 'The prepared brochure directory moved during preparation.');
    return receipt(destination, directory.identity, manifest);
  } catch (error) {
    throw normalizeError(error);
  } finally {
    await original?.close();
    await directory?.handle.close();
  }
}

/** Reopen private prepared data and prove every excerpt's original page range. */
export async function verifyBrochure({ directory, ...options } = {}) {
  const settings = checkedOptions(options);
  const path = checkedPath(directory, 'directory');
  let opened;
  try {
    opened = await safeDirectory(path);
    const manifest = await runProcessor({
      original: opened.handle,
      directory: opened.handle,
      config: { mode: 'verify' },
      ...settings,
    });
    const current = await lstat(path, { bigint: true });
    if (identity(current) !== opened.identity)
      fail('DIRECTORY_CHANGED', 'The prepared brochure directory moved during verification.');
    return receipt(path, opened.identity, manifest);
  } catch (error) {
    throw normalizeError(error);
  } finally {
    await opened?.handle.close();
  }
}

/** Read one verified excerpt. index is zero-based; original page numbers are one-based. */
export async function readBrochurePart({ brochure, index } = {}) {
  if (!receipts.has(brochure))
    fail('UNVERIFIED_BROCHURE', 'Use prepareBrochure or verifyBrochure before reading excerpts.');
  if (!Number.isInteger(index) || index < 0 || index >= brochure.manifest.parts.length)
    fail('INVALID_PART', 'index must select one prepared excerpt.');
  const part = brochure.manifest.parts[index];
  let directory;
  let file;
  try {
    directory = await safeDirectory(brochure.directory, receipts.get(brochure));
    // Descriptor paths keep later reads anchored to the opened directory even if
    // a parent path changes. Supported hosts provide /proc/self/fd or /dev/fd.
    let descriptorPath = `/proc/self/fd/${directory.handle.fd}`;
    try {
      await lstat(descriptorPath);
    } catch {
      descriptorPath = `/dev/fd/${directory.handle.fd}`;
    }
    file = await open(
      join(descriptorPath, part.filename),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    const before = await file.stat({ bigint: true });
    if (!before.isFile() || before.size !== BigInt(part.bytes))
      fail('EXCERPT_HASH_MISMATCH', 'The excerpt is not the recorded regular file.');
    const blocks = [];
    const hasher = createHash('sha256');
    let length = 0;
    for (;;) {
      const block = Buffer.allocUnsafe(CHUNK_BYTES);
      const { bytesRead } = await file.read(block, 0, block.length, null);
      if (!bytesRead) break;
      length += bytesRead;
      if (length > part.bytes || length > BROCHURE_LIMITS.partBytes)
        fail('EXCERPT_HASH_MISMATCH', 'The excerpt grew while reading.');
      const value = block.subarray(0, bytesRead);
      hasher.update(value);
      blocks.push(value);
    }
    if (
      length !== part.bytes ||
      hasher.digest('hex') !== part.sha256 ||
      signature(before) !== signature(await file.stat({ bigint: true }))
    )
      fail('EXCERPT_HASH_MISMATCH', 'The excerpt changed after verification.');
    return {
      filename: part.filename,
      media_type: 'application/pdf',
      bytes: Buffer.concat(blocks, length),
      document_origin: {
        ...brochure.manifest.original,
        start_page: part.start_page,
        end_page: part.end_page,
      },
    };
  } catch (error) {
    throw normalizeError(error);
  } finally {
    await file?.close();
    await directory?.handle.close();
  }
}
