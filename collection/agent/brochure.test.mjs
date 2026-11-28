import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, mkdtemp, open, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import {
  BROCHURE_LIMITS,
  BrochureError,
  prepareBrochure,
  readBrochurePart,
  verifyBrochure,
} from './brochure.mjs';

const python = process.env.CODEX_PRIMARY_RUNTIME_PYTHON || 'python3';
let directory;
let sequence = 0;
const output = () => join(directory, `prepared-${++sequence}`);
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');

before(async () => {
  directory = await mkdtemp(join(tmpdir(), 'knowledge-brochure-'));
  execFileSync(
    python,
    [
      '-c',
      String.raw`
import fitz, os, sys
root = sys.argv[1]
for count in [23, 300, 1001]:
    with fitz.open() as doc:
        for i in range(count):
            page = doc.new_page()
            page.insert_text((72, 72), f'ORIGINAL EVIDENCE PAGE {i + 1}')
            if i == 2:
                page.add_text_annot((100, 100), 'Original page note')
        doc.save(os.path.join(root, f'{count}.pdf'))
with fitz.open() as doc:
    doc.new_page().insert_text((72, 72), 'Private source')
    doc.save(os.path.join(root, 'encrypted.pdf'), encryption=fitz.PDF_ENCRYPT_AES_256,
             owner_pw='owner-fixture', user_pw='user-fixture')
with fitz.open() as doc:
    for i in range(2):
        page = doc.new_page(width=230, height=200)
        image = fitz.Pixmap(fitz.csRGB, 2300, 2000, os.urandom(2300 * 2000 * 3), False)
        page.insert_image(page.rect, pixmap=image)
    doc.save(os.path.join(root, 'large-parts.pdf'))
with fitz.open() as doc:
    page = doc.new_page(width=340, height=270)
    image = fitz.Pixmap(fitz.csRGB, 3400, 2700, os.urandom(3400 * 2700 * 3), False)
    page.insert_image(page.rect, pixmap=image)
    doc.save(os.path.join(root, 'large-page.pdf'))
`,
      directory,
    ],
    { timeout: 60_000, maxBuffer: 1024 * 1024 },
  );
});

after(async () => {
  if (directory) await rm(directory, { recursive: true, force: true });
});

async function prepare(name = '23.pdf', options = {}) {
  return prepareBrochure({ path: join(directory, name), outputDir: output(), python, ...options });
}

async function editManifest(brochure, edit) {
  const manifest = JSON.parse(await readFile(brochure.manifestPath, 'utf8'));
  await edit(manifest);
  await writeFile(brochure.manifestPath, JSON.stringify(manifest));
}

test('real PDF preparation preserves every original page and returns verified source identity', async () => {
  const brochure = await prepare();
  const original = await readFile(join(directory, '23.pdf'));
  assert.equal(brochure.manifest.original.sha256, hash(original));
  assert.equal(brochure.manifest.original.bytes, original.length);
  assert.deepEqual(brochure.manifest.coverage, { complete: true, pages: 23, parts: 3 });
  assert.deepEqual(
    brochure.manifest.parts.map(({ start_page, end_page }) => [start_page, end_page]),
    [
      [1, 8],
      [9, 16],
      [17, 23],
    ],
  );
  assert.deepEqual(await readFile(join(brochure.directory, 'original.snapshot.pdf')), original);
  assert.equal((await stat(brochure.directory)).mode & 0o777, 0o700);
  assert.equal((await stat(brochure.manifestPath)).mode & 0o777, 0o600);
  const reopened = await verifyBrochure({ directory: brochure.directory, python });
  const part = await readBrochurePart({ brochure: reopened, index: 1 });
  assert.equal(part.document_origin.start_page, 9);
  assert.equal(part.document_origin.end_page, 16);
  assert.equal(part.document_origin.sha256, hash(original));
  const extracted = execFileSync(
    python,
    [
      '-c',
      'import fitz,sys,json; d=fitz.open(stream=sys.stdin.buffer.read(),filetype="pdf"); print(json.dumps([p.get_text().strip() for p in d]))',
    ],
    { input: part.bytes, timeout: 10_000, maxBuffer: 1024 * 1024, encoding: 'utf8' },
  );
  assert.deepEqual(
    JSON.parse(extracted),
    Array.from({ length: 8 }, (_, index) => `ORIGINAL EVIDENCE PAGE ${index + 9}`),
  );
  assert.equal((await stat(join(brochure.directory, part.filename))).mode & 0o777, 0o600);
});

test('the same original and page ranges produce byte-identical excerpts across preparation runs', async () => {
  const first = await prepare();
  const second = await prepare();
  assert.deepEqual(first.manifest, second.manifest);
  for (let index = 0; index < first.manifest.parts.length; index += 1) {
    assert.deepEqual(
      (await readBrochurePart({ brochure: first, index })).bytes,
      (await readBrochurePart({ brochure: second, index })).bytes,
    );
  }
  assert.throws(() => {
    first.manifest.parts[0].start_page = 22;
  }, TypeError);
});

test('300-page brochures are split without relaxing the ordinary parser page limit', async () => {
  const brochure = await prepare('300.pdf', { batchPages: 20 });
  assert.equal(brochure.manifest.parts.length, 15);
  assert.equal(brochure.manifest.parts.at(-1).end_page, 300);
  assert.equal(
    brochure.manifest.parts.reduce((sum, part) => sum + part.pages, 0),
    300,
  );
  await verifyBrochure({ directory: brochure.directory, python });
});

test('oversized page batches split adaptively into complete bounded excerpts', async () => {
  const brochure = await prepare('large-parts.pdf', { batchPages: 2 });
  assert.ok(brochure.manifest.original.bytes > BROCHURE_LIMITS.partBytes);
  assert.deepEqual(
    brochure.manifest.parts.map(({ start_page, end_page }) => [start_page, end_page]),
    [
      [1, 1],
      [2, 2],
    ],
  );
  for (const part of brochure.manifest.parts) assert.ok(part.bytes <= BROCHURE_LIMITS.partBytes);
  await verifyBrochure({ directory: brochure.directory, python });
});

test('an oversized individual page fails without publishing a complete manifest', async () => {
  const destination = output();
  await assert.rejects(prepare('large-page.pdf', { outputDir: destination }), {
    code: 'BROCHURE_PAGE_TOO_LARGE',
  });
  await assert.rejects(readFile(join(destination, 'manifest.json')), { code: 'ENOENT' });
});

test('forged excerpt hashes cannot establish a false original page range', async () => {
  const brochure = await prepare();
  const replacement = await readFile(join(brochure.directory, brochure.manifest.parts[1].filename));
  await writeFile(join(brochure.directory, brochure.manifest.parts[0].filename), replacement);
  await editManifest(brochure, (manifest) => {
    manifest.parts[0].bytes = replacement.length;
    manifest.parts[0].sha256 = hash(replacement);
  });
  await assert.rejects(verifyBrochure({ directory: brochure.directory, python }), {
    code: 'EXCERPT_ORIGIN_MISMATCH',
  });
});

test('missing pages and traversal filenames are rejected before reading excerpt files', async () => {
  for (const mutate of [
    (manifest) => {
      manifest.parts[1].start_page += 1;
    },
    (manifest) => {
      manifest.parts[0].filename = '../23.pdf';
    },
    (manifest) => {
      manifest.parts.pop();
      manifest.coverage.parts -= 1;
    },
  ]) {
    const brochure = await prepare();
    await editManifest(brochure, mutate);
    await assert.rejects(verifyBrochure({ directory: brochure.directory, python }), {
      code: 'INVALID_MANIFEST',
    });
  }
});

test('changed snapshots and changed parts invalidate verification and live receipts', async () => {
  const brochure = await prepare();
  const path = join(brochure.directory, brochure.manifest.parts[0].filename);
  const bytes = await readFile(path);
  bytes[bytes.length - 2] ^= 1;
  await writeFile(path, bytes);
  await assert.rejects(readBrochurePart({ brochure, index: 0 }), { code: 'EXCERPT_HASH_MISMATCH' });
  await assert.rejects(verifyBrochure({ directory: brochure.directory, python }), {
    code: 'EXCERPT_HASH_MISMATCH',
  });
  await writeFile(join(brochure.directory, 'original.snapshot.pdf'), Buffer.from('%PDF-invalid'));
  await assert.rejects(verifyBrochure({ directory: brochure.directory, python }), {
    code: 'ORIGINAL_HASH_MISMATCH',
  });
});

test('unverified serialized metadata cannot be passed as a trusted live receipt', async () => {
  const brochure = await prepare();
  await assert.rejects(readBrochurePart({ brochure: structuredClone(brochure), index: 0 }), {
    code: 'UNVERIFIED_BROCHURE',
  });
  await assert.rejects(readBrochurePart({ brochure, index: -1 }), { code: 'INVALID_PART' });
  await assert.rejects(readBrochurePart({ brochure, index: brochure.manifest.parts.length }), {
    code: 'INVALID_PART',
  });
});

test('existing destinations and symlinked inputs or parents are never followed or overwritten', async () => {
  const brochure = await prepare();
  const originalManifest = await readFile(brochure.manifestPath);
  await assert.rejects(prepare('23.pdf', { outputDir: brochure.directory }), {
    code: 'DESTINATION_EXISTS',
  });
  assert.deepEqual(await readFile(brochure.manifestPath), originalManifest);
  await symlink(join(directory, '23.pdf'), join(directory, 'link.pdf'));
  await assert.rejects(prepare('link.pdf'), { code: 'UNSAFE_PATH' });
  const linkedParent = join(directory, 'linked-parent');
  await symlink(directory, linkedParent);
  await assert.rejects(
    prepareBrochure({ path: join(linkedParent, '23.pdf'), outputDir: output(), python }),
    { code: 'UNSAFE_PATH' },
  );
  await assert.rejects(prepare('23.pdf', { outputDir: join(linkedParent, 'escaped') }), {
    code: 'UNSAFE_PATH',
  });
  const part = join(brochure.directory, brochure.manifest.parts[0].filename);
  await rm(part);
  await symlink(join(directory, '23.pdf'), part);
  await assert.rejects(readBrochurePart({ brochure, index: 0 }), { code: 'UNSAFE_PATH' });
  await assert.rejects(verifyBrochure({ directory: brochure.directory, python }), {
    code: 'INVALID_FILE',
  });
});

test('private storage mode, file size, page count, encryption and invalid PDFs are enforced', async () => {
  const brochure = await prepare();
  await chmod(brochure.directory, 0o755);
  await assert.rejects(verifyBrochure({ directory: brochure.directory, python }), {
    code: 'PRIVATE_DIRECTORY_REQUIRED',
  });
  await chmod(brochure.directory, 0o700);
  const oversized = await open(join(directory, 'oversized.pdf'), 'wx', 0o600);
  await oversized.truncate(BROCHURE_LIMITS.originalBytes + 1);
  await oversized.close();
  await assert.rejects(prepare('oversized.pdf'), { code: 'BROCHURE_SIZE_LIMIT' });
  await assert.rejects(prepare('1001.pdf'), { code: 'BROCHURE_PAGE_LIMIT' });
  await assert.rejects(prepare('encrypted.pdf'), { code: 'ENCRYPTED_PDF' });
  await writeFile(join(directory, 'invalid.pdf'), 'This is not a PDF.');
  await assert.rejects(prepare('invalid.pdf'), { code: 'INVALID_PDF' });
});

test('cancellation and missing processors return explicit errors without complete manifests', async () => {
  const aborted = new AbortController();
  aborted.abort();
  await assert.rejects(prepare('23.pdf', { signal: aborted.signal }), { code: 'ABORTED' });
  const destination = output();
  await assert.rejects(
    prepare('23.pdf', { outputDir: destination, python: join(directory, 'missing-python') }),
    { code: 'PROCESSOR_UNAVAILABLE' },
  );
  await assert.rejects(readFile(join(destination, 'manifest.json')), { code: 'ENOENT' });
  const slow = join(directory, 'slow-python');
  await writeFile(slow, '#!/bin/sh\nexec sleep 10\n', { mode: 0o700 });
  const controller = new AbortController();
  const pending = prepare('23.pdf', { python: slow, signal: controller.signal });
  setTimeout(() => controller.abort(), 100);
  await assert.rejects(pending, { code: 'ABORTED' });
  await assert.rejects(prepare('23.pdf', { python: slow, timeoutMs: 100 }), {
    code: 'BROCHURE_TIMEOUT',
  });
});

test('preparation options have hard bounds and report typed failures', async () => {
  for (const options of [
    { batchPages: 0 },
    { batchPages: 21 },
    { batchPages: 1.5 },
    { timeoutMs: 180001 },
  ]) {
    await assert.rejects(
      prepare('23.pdf', options),
      (error) => error instanceof BrochureError && error.code === 'INVALID_OPTIONS',
    );
  }
});

test('serializer upgrades require explicit fresh preparation rather than unverifiable reuse', async () => {
  const brochure = await prepare();
  await editManifest(brochure, (manifest) => {
    manifest.serializer.version = '0.0.0-fixture';
  });
  await assert.rejects(verifyBrochure({ directory: brochure.directory, python }), {
    code: 'BROCHURE_SERIALIZER_CHANGED',
  });
});

test('named pipes are rejected without blocking file opens', async () => {
  const pipe = join(directory, 'source-pipe.pdf');
  execFileSync('mkfifo', [pipe], { timeout: 1000 });
  await assert.rejects(prepare('source-pipe.pdf'), { code: 'INVALID_FILE' });
  const brochure = await prepare();
  const part = join(brochure.directory, brochure.manifest.parts[0].filename);
  await rm(part);
  execFileSync('mkfifo', [part], { timeout: 1000 });
  await assert.rejects(readBrochurePart({ brochure, index: 0 }), {
    code: 'EXCERPT_HASH_MISMATCH',
  });
  await assert.rejects(verifyBrochure({ directory: brochure.directory, python }), {
    code: 'INVALID_FILE',
  });
});
