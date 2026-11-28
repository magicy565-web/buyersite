import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createMcpDispatcher } from './mcp.mjs';
import { openUgcVideo } from './ugc.mjs';

test('MCP UGC draft, approved submission, restart, and provider completion', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'buyersite-ugc-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let version = '1';
  let submissions = 0;
  const fact = { field: 'color', value: 'Oak', evidence: ['catalog-page-3'] };
  const hub = { profile: () => ({ version, facts: [fact] }) };
  const config = {
    databasePath: join(dir, 'hub.db'),
    env: {
      KI_HUB_ALLOW_UGC_VIDEO: 'yes',
      KI_HUB_MUSE2API_URL: 'http://127.0.0.1:18610',
      KI_HUB_MUSE2API_KEY: 'test-key',
    },
    enterpriseId: 'shop',
    actorId: 'editor',
    hub,
    fetchImpl: async (url, options) => {
      assert.equal(options.headers.Authorization, 'Bearer test-key');
      if (options.method === 'POST') {
        submissions++;
        assert.equal(url.pathname, '/v1/videos');
        const body = JSON.parse(options.body);
        assert.equal(body.prompt, 'Approved prompt');
        assert.equal(body.images[0].url, 'https://example.com/product.webp');
        return Response.json({ id: 'video_task', status: 'queued' });
      }
      assert.equal(url.pathname, '/v1/videos/video_task');
      return Response.json({ status: 'completed', progress: 100, url: '/v1/media/video.mp4' });
    },
  };
  assert.equal(openUgcVideo({ ...config, env: {} }), undefined);
  const ugc = openUgcVideo(config);
  const dispatch = createMcpDispatcher({ hub, ugc });
  await dispatch({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18' },
  });
  await dispatch({ jsonrpc: '2.0', method: 'notifications/initialized' });
  const call = async (name, args) =>
    (
      await dispatch({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name, arguments: args },
      })
    ).result;
  const drafted = await call('draft_ugc_video', {
    entity: 'product:vanity',
    reference_url: 'https://example.com/product.webp',
  });
  const { draft_id, facts, prompt } = JSON.parse(drafted.content[0].text);
  assert.deepEqual(facts, [fact]);
  assert.match(prompt, /color: Oak/);
  assert.equal(
    (await call('generate_ugc_video', { draft_id, approved: false })).content[0].text,
    'VIDEO_APPROVAL_REQUIRED',
  );
  version = '2';
  const args = { draft_id, approved: true, prompt: 'Approved prompt' };
  assert.equal((await call('generate_ugc_video', args)).content[0].text, 'VIDEO_KNOWLEDGE_CHANGED');
  version = '1';
  for (let i = 0; i < 2; i++)
    assert.equal(
      JSON.parse((await call('generate_ugc_video', args)).content[0].text).task_id,
      'video_task',
    );
  assert.equal(submissions, 1);
  ugc.close();
  const reopened = openUgcVideo(config);
  const otherActor = openUgcVideo({ ...config, actorId: 'another-editor' });
  try {
    await assert.rejects(otherActor.status({ draft_id }), { code: 'VIDEO_DRAFT_NOT_FOUND' });
    assert.deepEqual(await reopened.status({ draft_id }), {
      draft_id,
      task_id: 'video_task',
      status: 'succeeded',
      progress: 100,
      video_url: 'http://127.0.0.1:18610/v1/media/video.mp4',
    });
  } finally {
    reopened.close();
    otherActor.close();
  }
});
