import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

test('the stdio server creates, generates and previews an isolated two-page site', { timeout: 120_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'buyersite-mcp-'));
  const projectId = 'northstar-studio';
  const client = new Client({ name: 'buyersite-test', version: '1.0.0' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(import.meta.dirname, 'server.mjs')],
    env: { ...process.env, BUYERSITE_PROJECT_ROOT: root },
    stderr: 'inherit',
  });
  const call = (name, args = { projectId }) => client.callTool({ name, arguments: args }, undefined, { timeout: 100_000 });
  try {
    await client.connect(transport);
    assert.deepEqual((await client.listTools()).tools.map(({ name }) => name), [
      'create_project', 'get_design_brief', 'propose_designs', 'preview_design', 'select_design', 'generate_site', 'preview_site',
    ]);
    assert.equal((await call('preview_site')).isError, true);

    const input = {
      projectId, name: 'Northstar Studio', business: 'Architecture practice', audience: 'Homeowners', siteType: 'luxury',
      pages: [
        { id: 'home', path: '/', title: 'Home', purpose: 'Meet the studio', sections: [
          { component: 'hero-split', content: { heading: 'Spaces for slower living', ctaLabel: 'Selected work', ctaHref: '/work/' } },
          { component: 'project-grid', content: { items: [{ title: 'Coast house', category: 'Residential' }] } },
        ] },
        { id: 'work', path: '/work/', title: 'Work', purpose: 'See our portfolio', sections: [
          { component: 'hero-fullscreen', variant: 'case-study', content: { heading: 'House by the coast', items: [
            { title: 'Arrival', image: 'https://example.org/arrival.webp', imageAlt: 'House and coastline' },
            { title: 'Inside', image: 'https://example.org/inside.webp', body: 'The windows open to the sea.' },
          ] } },
          { component: 'image-gallery', content: { items: [{ title: 'The facade', image: 'https://example.org/facade.webp' }] } },
        ] },
      ],
    };
    const created = await call('create_project', input);
    assert.deepEqual(created.structuredContent.pages, ['/', '/work/']);
    assert.equal((await call('create_project', input)).isError, true);
    assert.equal((await call('generate_site', { projectId: '../outside' })).isError, true);
    assert.equal((await call('preview_site')).isError, true);

    const build = await call('generate_site');
    assert.equal(build.isError, undefined, build.content[0]?.text);
    const generated = build.structuredContent;
    assert.match(generated.sourceFingerprint, /^[a-f0-9]{64}$/);
    assert.deepEqual((await call('generate_site')).structuredContent, generated);
    const { url } = (await call('preview_site')).structuredContent;
    assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/$/);
    assert.equal((await call('preview_site')).structuredContent.url, url);
    const home = await fetch(url);
    assert.equal(home.status, 200);
    assert.equal(home.headers.get('x-robots-tag'), 'noindex, nofollow');
    const html = await home.text();
    assert.match(html, /data-theme="luxury"/);
    assert.match(html, /Spaces for slower living/);
    assert.match(html, /href="\/work\//);
    assert.match(html, /<buyersite-filter>[\s\S]*data-filter="Residential"/);
    const script = html.match(/<script[^>]+src="([^"]+\.js)"/);
    const scriptCode = script ? await (await fetch(new URL(script[1], url))).text() : html;
    assert.match(scriptCode, /customElements\.define\(['"`]buyersite-filter['"`]/);
    const work = await (await fetch(new URL('/work/', url))).text();
    assert.match(work, /House by the coast/);
    assert.match(work, /class="case-study"/);
    assert.match(work, /data-orientation="vertical"/);
    assert.match(work, /The windows open to the sea/);
    assert.match(work, /<buyersite-gallery>[\s\S]*<dialog/);
    const missing = await fetch(new URL('/missing/', url));
    assert.equal(missing.status, 404);
    assert.match(await missing.text(), /Page not found/);

    const starters = { luxury: 'hero-fullscreen', saas: 'hero-split', commerce: 'hero-fullscreen', creative: 'hero-editorial' };
    for (const [siteType, hero] of Object.entries(starters)) {
      const projectId = `theme-${siteType}`;
      const created = await call('create_project', { projectId, name: `Starter ${siteType}`, siteType, business: 'Test business', audience: 'Test audience', goals: ['Make planning easier'] });
      assert.deepEqual(created.structuredContent.pages, ['/']);
      const build = await call('generate_site', { projectId });
      assert.ok(!build.isError, build.content[0]?.text);
      const preview = await call('preview_site', { projectId });
      const html = await (await fetch(preview.structuredContent.url)).text();
      assert.match(html, new RegExp(`data-theme="${siteType}"`));
      assert.match(html, new RegExp(`class="hero ${hero} `));
      assert.match(html, /href="#overview"/);
      assert.match(html, /id="overview"/);
      assert.match(html, /Make planning easier/);
    }
  } finally {
    await client.close();
    await rm(root, { recursive: true, force: true });
  }
});
