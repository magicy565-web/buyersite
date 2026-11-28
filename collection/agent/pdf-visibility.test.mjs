import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { parseAsset } from './parse.mjs';

const python = process.env.CODEX_PRIMARY_RUNTIME_PYTHON || 'python3';
let directory;

before(async () => {
  directory = await mkdtemp(join(tmpdir(), 'buyersite-pdf-visibility-'));
  execFileSync(
    python,
    [
      '-c',
      String.raw`
import fitz, os, sys
root = sys.argv[1]
def create():
    doc = fitz.open()
    return doc, doc.new_page(width=400, height=300)
def save(doc, name):
    doc.save(os.path.join(root, name + '.pdf'))
    doc.close()

doc, page = create()
page.insert_text((40, 50), 'STALE TEMPLATE HEADER', fontsize=16)
page.draw_rect(page.rect, fill=(.9,.9,.9), color=None)
page.insert_text((40, 50), 'CURRENT PRODUCT A100', fontsize=16)
page.insert_text((40, 90), 'WARRANTY: moving parts 12 months', fontsize=12)
save(doc, 'covered')

doc, page = create()
page.insert_text((40, 70), 'KEEP HIDDEN END', fontsize=16)
area = page.search_for('HIDDEN')[0]
page.draw_rect(area + (-.1,-3,.1,3), fill=(1,1,1), color=None)
save(doc, 'partial-word')

doc, page = create()
page.insert_text((40, 70), 'ALPHA', fontsize=20)
box = page.get_texttrace()[0]['chars'][0][3]
page.draw_rect(fitz.Rect(box[0], box[1], (box[0]+box[2])/2, box[3]), fill=(1,1,1), color=None)
save(doc, 'partial-glyph')

doc, page = create()
page.insert_text((100, 150), 'HOLE TEXT', fontsize=16)
shape = page.new_shape()
shape.draw_rect(page.rect)
shape.draw_rect(fitz.Rect(60,100,330,200))
shape.finish(fill=(1,1,1), color=None, even_odd=True)
shape.commit()
save(doc, 'complex-hole')

doc, page = create()
page.draw_rect(page.rect, fill=(0,0,0), color=None)
page.insert_text((40, 70), 'REAL WHITE TEXT', fontsize=16, color=(1,1,1))
save(doc, 'white')

doc, page = create()
page.insert_text((40, 60), 'SHARED MODEL', fontsize=16)
page.draw_rect(fitz.Rect(20,20,250,80), fill=(1,1,1), color=None)
page.insert_text((40, 150), 'SHARED MODEL', fontsize=16)
save(doc, 'same-text-elsewhere')

doc, page = create()
page.insert_text((40, 70), 'SAME ORIGIN', fontsize=16)
page.draw_rect(page.rect, fill=(1,1,1), color=None)
page.insert_text((40, 70), 'SAME ORIGIN', fontsize=16)
save(doc, 'same-origin')

doc, page = create()
page.insert_text((40, 70), 'CLIPPED COVER KEEPS TEXT', fontsize=16)
page.draw_rect(page.rect, fill=(1,1,1), color=None)
xref = page.get_contents()[-1]
doc.update_stream(xref, b'q\n0 0 20 20 re W n\n' + doc.xref_stream(xref) + b'\nQ\n')
save(doc, 'clipped')

doc, page = create()
page.insert_text((40, 70), 'TRANSLUCENT COVER KEEPS TEXT', fontsize=16)
page.draw_rect(page.rect, fill=(1,1,1), color=None, fill_opacity=.2)
save(doc, 'translucent')
`,
      directory,
    ],
    { timeout: 20_000, maxBuffer: 1024 * 1024, windowsHide: true },
  );
});

after(async () => {
  if (directory) await rm(directory, { recursive: true, force: true });
});

async function parse(name) {
  return parseAsset(
    { filename: `${name}.pdf`, bytes: await readFile(join(directory, `${name}.pdf`)) },
    { python },
  );
}

function contents(result) {
  return result.segments.map((segment) => segment.text).join('\n');
}

function blocks(result) {
  return result.segments
    .flatMap((segment) => segment.structure.text_blocks)
    .map((block) => block.text)
    .join('\n');
}

test('later opaque page background removes stale template text from evidence and layout', async () => {
  const result = await parse('covered');
  for (const text of [contents(result), blocks(result)]) {
    assert.doesNotMatch(text, /STALE TEMPLATE/);
    assert.match(text, /CURRENT PRODUCT A100/);
    assert.match(text, /WARRANTY: moving parts 12 months/);
  }
  assert.equal(result.status, 'partial');
  assert.ok(result.warnings.some((warning) => warning.code === 'PAGE_TEXT_OCCLUDED'));
  assert.ok(result.pages[0].text_visibility.filtered_characters > 0);
  assert.equal(result.pages[0].text_visibility.method, 'opaque_rectangle_paint_order');
  assert.deepEqual(result.segments[0].locator, { kind: 'page', page: 1 });
});

test('whole covered characters are removed without joining surrounding words', async () => {
  const result = await parse('partial-word');
  for (const text of [contents(result), blocks(result)]) {
    assert.doesNotMatch(text, /HIDDEN/);
    assert.match(text.replace(/\s+/g, ' '), /KEEP END/);
    assert.doesNotMatch(text, /KEEPEND/);
  }
});

test('partially covered glyphs are retained with an explicit review warning', async () => {
  const result = await parse('partial-glyph');
  assert.match(contents(result), /ALPHA/);
  assert.ok(result.warnings.some((warning) => warning.code === 'PAGE_TEXT_VISIBILITY_UNCERTAIN'));
  assert.equal(result.pages[0].text_visibility.status, 'needs_review');
});

test('a complex filled path bounding box does not erase text in its hole', async () => {
  const result = await parse('complex-hole');
  assert.match(contents(result), /HOLE TEXT/);
  assert.match(blocks(result), /HOLE TEXT/);
  assert.equal(result.pages[0].text_visibility.filtered_characters, 0);
  assert.ok(result.warnings.some((warning) => warning.code === 'PAGE_TEXT_VISIBILITY_UNCERTAIN'));
});

test('visible white text on an earlier dark background is retained', async () => {
  const result = await parse('white');
  assert.match(contents(result), /REAL WHITE TEXT/);
  assert.equal(result.pages[0].text_visibility.filtered_characters, 0);
  assert.ok(!result.warnings.some((warning) => warning.code === 'PAGE_TEXT_OCCLUDED'));
});

test('the same words at an uncovered location remain after another occurrence is hidden', async () => {
  const result = await parse('same-text-elsewhere');
  assert.equal(contents(result).match(/SHARED MODEL/g)?.length, 1);
  assert.equal(blocks(result).match(/SHARED MODEL/g)?.length, 1);
  assert.ok(result.pages[0].text_visibility.filtered_characters > 0);
});

test('ambiguous duplicate character origins retain visible words and request review', async () => {
  const result = await parse('same-origin');
  assert.match(contents(result), /SAME ORIGIN/);
  assert.ok(result.warnings.some((warning) => warning.code === 'PAGE_TEXT_VISIBILITY_UNCERTAIN'));
});

test('clipping prevents a large rectangle from being treated as full coverage', async () => {
  const result = await parse('clipped');
  assert.match(contents(result), /CLIPPED COVER KEEPS TEXT/);
  assert.equal(result.pages[0].text_visibility.filtered_characters, 0);
});

test('a translucent covering rectangle does not erase readable text', async () => {
  const result = await parse('translucent');
  assert.match(contents(result), /TRANSLUCENT COVER KEEPS TEXT/);
  assert.equal(result.pages[0].text_visibility.filtered_characters, 0);
  assert.ok(result.warnings.some((warning) => warning.code === 'PAGE_TEXT_VISIBILITY_UNCERTAIN'));
});
