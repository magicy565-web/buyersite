import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { designProposal } from './fixtures/design-brief.mjs';

test('design batches reject cosmetic alternatives and render the exact selected direction', { timeout: 120_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'buyersite-designs-'));
  const client = new Client({ name: 'buyersite-design-test', version: '1.0.0' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(import.meta.dirname, 'server.mjs')],
    env: { ...process.env, BUYERSITE_PROJECT_ROOT: root },
    stderr: 'inherit',
  });
  const call = (name, args = {}) => client.callTool({ name, arguments: args }, undefined, { timeout: 100_000 });
  const success = async (name, args) => {
    const result = await call(name, args);
    assert.ok(!result.isError, result.content[0]?.text);
    return result.structuredContent;
  };
  try {
    await client.connect(transport);
    assert.ok((await success('get_design_brief')).componentOptions.some(({ id }) => id === 'hero-fullscreen'));

    const repetitions = structuredClone(designProposal);
    repetitions.directions[1].pages = structuredClone(repetitions.directions[0].pages);
    repetitions.directions[1].pages[0].sections[0].content.heading = 'Restyled title';
    const duplicate = await call('propose_designs', repetitions);
    assert.equal(duplicate.isError, true);
    assert.match(duplicate.content[0].text, /repeats an opening/);

    const brokenLinks = structuredClone(designProposal);
    brokenLinks.directions[0].pages[0].sections[0].content.ctaHref = '#nowhere';
    const broken = await call('propose_designs', brokenLinks);
    assert.equal(broken.isError, true);
    assert.match(broken.content[0].text, /no matching page or anchor/);

    const [batch, replay] = await Promise.all([
      success('propose_designs', designProposal), success('propose_designs', designProposal),
    ]);
    assert.deepEqual(batch, replay);
    assert.equal(new Set(batch.directions.map(({ opening }) => JSON.stringify(opening))).size, 3);
    const { projectId, batchId } = batch;
    const directionId = 'walkthrough';
    const choice = { projectId, batchId, directionId };

    const before = await call('select_design', choice);
    assert.equal(before.isError, true);
    assert.match(before.content[0].text, /preview/);
    assert.equal((await call('generate_site', { projectId })).isError, true);

    const candidates = await Promise.all(batch.directions.map(({ directionId }) =>
      success('preview_design', { projectId, batchId, directionId })));
    assert.equal(new Set(candidates.map(({ url }) => url)).size, 3);
    const selectedHtml = await (await fetch(candidates[0].url)).text();
    assert.match(selectedHtml, /<buyersite-tabs/);
    assert.match(await (await fetch(candidates[1].url)).text(), /Before you end a shift/);
    assert.match(await (await fetch(candidates[2].url)).text(), /data-filter="Decision"/);

    const [selected, selectedAgain] = await Promise.all([success('select_design', choice), success('select_design', choice)]);
    assert.deepEqual(selected, selectedAgain);
    assert.equal(selected.sourceFingerprint, candidates[0].sourceFingerprint);
    assert.equal((await call('select_design', { ...choice, directionId: 'compare' })).isError, true);
    const generated = await success('generate_site', { projectId });
    assert.equal(generated.sourceFingerprint, selected.sourceFingerprint);
    const { url } = await success('preview_site', { projectId });
    assert.equal(await (await fetch(url)).text(), selectedHtml);
  } finally {
    await client.close();
    await rm(root, { recursive: true, force: true });
  }
});
