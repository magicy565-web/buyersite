import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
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
      provider_id: 'default',
      progress: 100,
      video_url: 'http://127.0.0.1:18610/v1/media/video.mp4',
    });
  } finally {
    reopened.close();
    otherActor.close();
  }
});

test('multiple APIs retain task routing across default changes and key rotation', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'buyersite-ugc-providers-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const entries = [
    { id: 'primary', url: 'http://127.0.0.1:18610', key_env: 'KI_HUB_MUSE2API_KEY_PRIMARY' },
    { id: 'second', url: 'https://video.example.com', key_env: 'KI_HUB_MUSE2API_KEY_SECOND' },
  ];
  const env = {
    KI_HUB_ALLOW_UGC_VIDEO: 'yes',
    KI_HUB_MUSE2API_PROVIDERS: JSON.stringify(entries),
    KI_HUB_MUSE2API_KEY_PRIMARY: 'primary-key',
    KI_HUB_MUSE2API_KEY_SECOND: 'second-key',
    KI_HUB_MUSE2API_DEFAULT_PROVIDER: 'primary',
  };
  const calls = [];
  const config = {
    env,
    databasePath: join(dir, 'hub.db'),
    enterpriseId: 'shop',
    actorId: 'editor',
    hub: { profile: () => ({ version: '1', facts: [] }) },
    fetchImpl: async (url, options) => {
      calls.push([url.origin, options.method, options.headers.Authorization]);
      return options.method === 'POST'
        ? Response.json({ id: 'same_task_id' })
        : Response.json({ status: 'completed', url: '/v1/media/video.mp4' });
    },
  };
  const service = openUgcVideo(config);
  const draft = () =>
    service.draft({
      entity: 'product:vanity',
      reference_url: 'https://example.com/product.webp',
    });
  const first = draft();
  const second = draft();
  await assert.rejects(
    service.generate({
      draft_id: second.draft_id,
      approved: true,
      provider_id: 'missing',
    }),
    { code: 'VIDEO_PROVIDER_NOT_CONFIGURED' },
  );
  assert.equal(
    (await service.generate({ draft_id: first.draft_id, approved: true })).provider_id,
    'primary',
  );
  const args = { draft_id: second.draft_id, approved: true, provider_id: 'second' };
  assert.equal((await service.generate(args)).provider_id, 'second');
  await assert.rejects(service.generate({ ...args, provider_id: 'primary' }), {
    code: 'VIDEO_DRAFT_ALREADY_SUBMITTED',
  });
  service.close();

  env.KI_HUB_MUSE2API_DEFAULT_PROVIDER = 'second';
  env.KI_HUB_MUSE2API_KEY_SECOND = 'rotated-key';
  const reopened = openUgcVideo(config);
  try {
    assert.equal((await reopened.status(first)).provider_id, 'primary');
    assert.equal(
      (await reopened.status(second)).video_url,
      'https://video.example.com/v1/media/video.mp4',
    );
  } finally {
    reopened.close();
  }
  assert.deepEqual(calls, [
    ['http://127.0.0.1:18610', 'POST', 'Bearer primary-key'],
    ['https://video.example.com', 'POST', 'Bearer second-key'],
    ['http://127.0.0.1:18610', 'GET', 'Bearer primary-key'],
    ['https://video.example.com', 'GET', 'Bearer rotated-key'],
  ]);
  entries[1].url = 'https://replacement.example.com';
  env.KI_HUB_MUSE2API_PROVIDERS = JSON.stringify(entries);
  const changed = openUgcVideo(config);
  try {
    await assert.rejects(changed.status(second), { code: 'VIDEO_PROVIDER_ORIGIN_CHANGED' });
  } finally {
    changed.close();
  }
});

test('legacy tasks bind to their original backend and an ambiguous response cannot trigger a new submission', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'buyersite-ugc-migration-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const databasePath = join(dir, 'hub.db');
  const db = new DatabaseSync(databasePath);
  db.exec(`CREATE TABLE kh_ugc_video (
    tenant TEXT NOT NULL, actor TEXT NOT NULL, id TEXT NOT NULL,
    draft TEXT NOT NULL, submitted_prompt TEXT, task_id TEXT,
    PRIMARY KEY (tenant, actor, id)
  );
  INSERT INTO kh_ugc_video VALUES ('shop', 'editor', 'legacy', '{}', 'prompt', 'old_task');`);
  db.close();
  let submissions = 0;
  const env = {
    KI_HUB_ALLOW_UGC_VIDEO: 'yes',
    KI_HUB_MUSE2API_PROVIDERS: JSON.stringify([
      { id: 'new', url: 'https://new.example.com', key_env: 'KI_HUB_MUSE2API_KEY_NEW' },
      { id: 'old', url: 'https://old.example.com', key_env: 'KI_HUB_MUSE2API_KEY_OLD' },
    ]),
    KI_HUB_MUSE2API_LEGACY_PROVIDER: 'old',
    KI_HUB_MUSE2API_KEY_NEW: 'new-key',
    KI_HUB_MUSE2API_KEY_OLD: 'old-key',
  };
  const config = {
    env,
    databasePath,
    enterpriseId: 'shop',
    actorId: 'editor',
    hub: { profile: () => ({ version: '1', facts: [] }) },
    fetchImpl: async (url, options) => {
      if (options.method === 'POST') {
        submissions++;
        assert.equal(url.origin, 'https://new.example.com');
        return new Response(null, { status: 408 });
      }
      assert.equal(url.href, 'https://old.example.com/v1/videos/old_task');
      return Response.json({ status: 'processing' });
    },
  };
  const initial = openUgcVideo(config);
  const { draft_id } = initial.draft({
    entity: 'product:vanity',
    reference_url: 'https://example.com/vanity.webp',
  });
  try {
    await assert.rejects(initial.generate({ draft_id, approved: true }), {
      code: 'VIDEO_SUBMISSION_PENDING_OR_UNKNOWN',
    });
  } finally {
    initial.close();
  }
  env.KI_HUB_MUSE2API_LEGACY_PROVIDER = 'new';
  const restarted = openUgcVideo(config);
  try {
    assert.equal((await restarted.status({ draft_id: 'legacy' })).provider_id, 'old');
    assert.equal((await restarted.status({ draft_id })).status, 'submission_pending_or_unknown');
    await assert.rejects(restarted.generate({ draft_id, approved: true, provider_id: 'old' }), {
      code: 'VIDEO_SUBMISSION_PENDING_OR_UNKNOWN',
    });
    assert.equal(submissions, 1);
  } finally {
    restarted.close();
  }
});
