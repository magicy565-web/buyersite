import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { parseAsset } from './parse.mjs';

const python = process.env.CODEX_PRIMARY_RUNTIME_PYTHON || 'python3';
let directory;
let brochure;

// All PDF, PNG, Office, rendering and OCR work here uses real generated files.
// Every remote page/ASR hook is explicitly mocked; no live model is asserted.
before(async () => {
  directory = await mkdtemp(join(tmpdir(), 'buyersite-multimodal-'));
  execFileSync(
    python,
    [
      '-c',
      String.raw`
import io, os, sys
import fitz
from PIL import Image, ImageDraw, ImageFont
from docx import Document
from openpyxl import Workbook
root=sys.argv[1]
document=fitz.open()
for model,color in [('A100','red'),('B200','blue')]:
    image=Image.new('RGB',(300,200),color)
    stream=io.BytesIO(); image.save(stream,format='PNG')
    page=document.new_page(width=600,height=400)
    page.insert_text((40,50),'MODEL '+model+'\nMass: '+('25 kg' if model=='A100' else '40 kg'),fontsize=18)
    page.insert_image(fitz.Rect(40,120,340,320),stream=stream.getvalue())
page=document.new_page(width=600,height=400)
page.insert_text((40,50),'TEXT ONLY\nCompany profile',fontsize=18)
image=Image.new('RGB',(1200,300),'white')
draw=ImageDraw.Draw(image)
draw.text((40,50),'MODEL C300',fill='black',font=ImageFont.truetype('DejaVuSans.ttf',64))
draw.text((40,150),'MASS 50 KG',fill='black',font=ImageFont.truetype('DejaVuSans.ttf',64))
stream=io.BytesIO(); image.save(stream,format='PNG')
image.save(os.path.join(root,'label.png'))
page=document.new_page(width=600,height=150)
page.insert_image(page.rect,stream=stream.getvalue())
page=document.new_page(width=600,height=400)
page.insert_text((40,50),'MODEL D400\nFlow diagram',fontsize=18)
page.draw_rect(fitz.Rect(40,100,200,170)); page.draw_line((200,135),(300,135))
document.save(os.path.join(root,'brochure.pdf')); document.close()
document=Document(); document.add_heading('Product D400',1)
table=document.add_table(rows=2,cols=2)
for row,values in zip(table.rows,[['Model','Mass'],['D400','65 kg']]):
    for cell,value in zip(row.cells,values): cell.text=value
document.save(os.path.join(root,'table.docx'))
workbook=Workbook(); sheet=workbook.active; sheet.title='A100'
sheet.append(['Model','Mass']); sheet.append(['A100',25])
sheet=workbook.create_sheet('B200'); sheet.append(['B200',40])
workbook.save(os.path.join(root,'table.xlsx'))
`,
      directory,
    ],
    { timeout: 20_000, maxBuffer: 1024 * 1024 },
  );
  brochure = await readFile(join(directory, 'brochure.pdf'));
});

after(async () => {
  if (directory) await rm(directory, { recursive: true, force: true });
});

const parseBrochure = (options) =>
  parseAsset({ filename: 'brochure.pdf', bytes: brochure }, { python, ...options });

test('real multipage brochure preserves text, scans, drawing flags and stable region identities', async () => {
  const result = await parseBrochure();
  assert.equal(result.status, 'partial');
  assert.deepEqual(result.missing_processors, ['page_vision']);
  assert.deepEqual(
    result.pages.map((page) => page.region_id),
    ['page:1', 'page:2', 'page:3', 'page:4', 'page:5'],
  );
  assert.deepEqual(
    result.pages.map((page) => page.needs_visual_review),
    [true, true, false, true, true],
  );
  assert.equal(result.pages[3].has_embedded_text, false);
  assert.equal(result.pages[4].has_vector_graphics, true);
  assert.deepEqual(
    result.segments.map((segment) => segment.id),
    ['p1', 'p2', 'p3', 'p4', 'p5'],
  );
  assert.match(result.segments[3].text, /C300/);
  assert.equal(result.segments[3].method, 'ocr');
  assert.match(result.segments[0].structure.text_blocks[0].text, /A100/);
  assert.equal(result.segments[1].structure.region_id, 'page:2');
  assert.equal(result.segments[0].structure.text_blocks[0].bbox.length, 4);
});

test('real page rendering pairs original page text with separate mocked visual observations', async () => {
  const seen = [];
  const result = await parseBrochure({
    language: 'zh',
    glossary: ['A100', 'B200'],
    describePage: async (input) => {
      seen.push(input);
      assert.equal(input.filename, 'brochure.pdf');
      assert.equal(input.media_type, 'image/png');
      assert.deepEqual([...input.bytes.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
      assert.ok(input.bytes.length <= 2 * 1024 * 1024);
      assert.ok(input.bytes.readUInt32BE(16) <= 1601 && input.bytes.readUInt32BE(20) <= 1601);
      assert.equal(input.language, 'zh');
      assert.deepEqual(input.glossary, ['A100', 'B200']);
      assert.ok(input.signal instanceof AbortSignal);
      const model = { 1: 'A100', 2: 'B200', 4: 'C300', 5: 'D400' }[input.page];
      assert.match(input.text, new RegExp(model));
      for (const other of ['A100', 'B200', 'C300', 'D400'].filter((value) => value !== model))
        assert.ok(!input.text.includes(other));
      return {
        text: `Mock page ${input.page} visible model ${model}.`,
        observations: [{ kind: 'visible_text', text: model }],
        uncertainties: [],
      };
    },
  });
  assert.deepEqual(
    seen.map((input) => input.page),
    [1, 2, 4, 5],
  );
  assert.notDeepEqual(
    seen[0].bytes,
    seen[1].bytes,
    'Different pages carry different real renders.',
  );
  assert.equal(result.status, 'ready');
  assert.deepEqual(
    result.segments.filter((segment) => segment.method === 'vision').map((segment) => segment.id),
    ['p1-vision', 'p2-vision', 'p4-vision', 'p5-vision'],
  );
  const visual = result.segments.find((segment) => segment.id === 'p2-vision');
  assert.deepEqual(visual.locator, { kind: 'page', page: 2 });
  assert.deepEqual(visual.structure.text_segment_ids, ['p2']);
  assert.equal(visual.structure.region_id, 'page:2');
  assert.equal(result.pages[2].visual_status, 'not_requested');
  assert.ok(
    !JSON.stringify(result).includes('base64'),
    'Rendered bytes do not enter evidence or persistence.',
  );
  assert.ok(result.warnings.some((warning) => warning.code === 'PAGE_VISION_UNVERIFIED'));
  assert.ok(!result.warnings.some((warning) => warning.code === 'PDF_IMAGES_NOT_OCRD'));
});

test('visual page limits preserve all original page evidence and explicitly identify skipped pages', async () => {
  let calls = 0;
  const result = await parseBrochure({
    pageVisionMaxPages: 1,
    describePage: async () => {
      calls += 1;
      return { text: 'Mock visible label A100.' };
    },
  });
  assert.equal(calls, 1);
  assert.equal(result.status, 'partial');
  assert.equal(result.segments.filter((segment) => segment.method !== 'vision').length, 5);
  assert.deepEqual(
    result.pages.filter((page) => page.visual_status === 'skipped_budget').map((page) => page.page),
    [2, 4, 5],
  );
  assert.equal(
    result.warnings.filter((warning) => warning.code === 'PAGE_VISION_BUDGET').length,
    3,
  );
});

test('uncertain or failed visual hooks preserve source evidence without claiming diagram comprehension', async () => {
  const result = await parseBrochure({
    describePage: async (input) => {
      if (input.page === 2) throw new Error('private upstream response must not be logged');
      return {
        text: 'Mock readable label.',
        observations: [],
        uncertainties: input.page === 5 ? ['Arrow meaning is unclear.'] : [],
      };
    },
  });
  assert.equal(result.status, 'partial');
  assert.equal(result.pages[1].visual_status, 'failed');
  assert.equal(result.pages[4].visual_status, 'observed_with_uncertainty');
  assert.ok(
    result.segments.some((segment) => segment.id === 'p2' && segment.text.includes('B200')),
  );
  assert.ok(!result.segments.some((segment) => segment.id === 'p2-vision'));
  assert.ok(!JSON.stringify(result).includes('private upstream'));
  assert.ok(result.warnings.some((warning) => warning.code === 'PAGE_VISION_UNCERTAIN'));
});

test('one visual deadline aborts a slow mocked hook and admits no late visual evidence', async () => {
  let calls = 0;
  let aborted = false;
  const result = await parseBrochure({
    pageVisionBudgetMs: 1000,
    describePage: async (input) => {
      calls += 1;
      input.signal.addEventListener('abort', () => {
        aborted = true;
      });
      await delay(2500, undefined, { signal: input.signal });
      return { text: 'Late output must not be admitted.' };
    },
  });
  assert.equal(calls, 1);
  assert.equal(aborted, true);
  assert.equal(result.status, 'partial');
  assert.equal(result.segments.filter((segment) => segment.method === 'vision').length, 0);
});

test('page vision validates host budgets and bounded output before accepting observations', async () => {
  for (const options of [
    { pageVisionMaxPages: 21 },
    { pageVisionMaxPages: -1 },
    { pageVisionBudgetMs: 999 },
  ])
    await assert.rejects(parseBrochure(options), (error) =>
      error.code.startsWith('INVALID_PAGE_VISION'),
    );
  await assert.rejects(
    parseBrochure({ describePage: async () => ({ text: 'x'.repeat(20_001) }) }),
    { code: 'TEXT_LIMIT' },
  );
  await assert.rejects(
    parseBrochure({
      describePage: async () => ({
        text: 'Mock output',
        observations: [{ kind: 'auto_approved_fact', text: 'Unsupported classification' }],
      }),
    }),
    { code: 'INVALID_PROCESSOR_OUTPUT' },
  );
});

test('real Office structures keep sheet/cell and table/row correspondence', async () => {
  const workbook = await parseAsset(
    { filename: 'table.xlsx', bytes: await readFile(join(directory, 'table.xlsx')) },
    { python },
  );
  const first = workbook.segments.find((segment) => segment.id === 's1-r2');
  assert.equal(first.structure.region_id, 'sheet:1');
  assert.equal(first.structure.sheet, 'A100');
  assert.deepEqual(
    first.structure.cells.map((cell) => [cell.cell, cell.text]),
    [
      ['A2', 'A100'],
      ['B2', '25'],
    ],
  );
  assert.equal(workbook.segments.at(-1).structure.region_id, 'sheet:2');
  const document = await parseAsset(
    { filename: 'table.docx', bytes: await readFile(join(directory, 'table.docx')) },
    { python },
  );
  assert.equal(document.segments[0].structure.style, 'Heading 1');
  assert.equal(document.segments.at(-1).structure.region_id, 'table:1');
  assert.deepEqual(document.segments.at(-1).structure.cells, [
    { column: 1, text: 'D400' },
    { column: 2, text: '65 kg' },
  ]);
});

test('mock ASR preserves only supplied speaker and time labels and receives host terminology hints', async () => {
  const asset = { filename: 'recording.wav', bytes: Buffer.from('mock recording') };
  const result = await parseAsset(asset, {
    language: 'zh',
    glossary: ['星光泵'],
    transcribe: async (input) => {
      assert.equal(input.language, 'zh');
      assert.deepEqual(input.glossary, ['星光泵']);
      return {
        segments: [
          { text: 'Model A100', start_ms: 1000, end_ms: 2000, speaker: 'A' },
          { text: 'Mass 25 kg.' },
        ],
      };
    },
  });
  assert.equal(result.segments[0].locator.speaker, 'A');
  assert.equal(result.segments[0].structure.speaker, 'A');
  assert.deepEqual(result.segments[1].locator, { kind: 'audio' });
  assert.equal(result.segments[1].structure.speaker, undefined);
  await assert.rejects(
    parseAsset(asset, {
      transcribe: async () => ({ segments: [{ text: 'Mock text', speaker: '' }] }),
    }),
    { code: 'INVALID_SPEAKER' },
  );
});
