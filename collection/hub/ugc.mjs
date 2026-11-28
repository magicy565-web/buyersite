import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { entityKey, text } from './knowledge.mjs';

const fail = (code) => {
  throw Object.assign(new Error(code), { code });
};
const idPattern = /^[A-Za-z0-9_-]{1,128}$/;
const shots = {
  demo: 'Film one handheld demonstration of the product in use, in natural light.',
  unboxing: 'Reveal the product in one handheld shot, then pause on the product.',
  showcase: 'Move slowly from a three-quarter view toward one visible product detail.',
  testimonial: 'Use a presenter-led framing beside the product with a natural handheld camera.',
};

function providerConfig(env) {
  const legacyId = env.KI_HUB_MUSE2API_LEGACY_PROVIDER ?? 'default';
  let entries;
  try {
    entries = env.KI_HUB_MUSE2API_PROVIDERS
      ? JSON.parse(env.KI_HUB_MUSE2API_PROVIDERS)
      : [{ id: 'default', url: env.KI_HUB_MUSE2API_URL, key_env: 'KI_HUB_MUSE2API_KEY' }];
  } catch {
    fail('INVALID_VIDEO_PROVIDER');
  }
  if (!Array.isArray(entries) || !entries.length || entries.length > 20)
    fail('INVALID_VIDEO_PROVIDER');
  const providers = new Map();
  for (const entry of entries) {
    const { id, url, key_env } = entry ?? {};
    if (
      typeof id !== 'string' ||
      !idPattern.test(id) ||
      providers.has(id) ||
      typeof key_env !== 'string' ||
      !/^KI_HUB_MUSE2API_KEY(?:_[A-Z0-9_]+)?$/.test(key_env)
    )
      fail('INVALID_VIDEO_PROVIDER');
    let base;
    try {
      base = new URL(text(url, 2048));
    } catch {
      fail('INVALID_VIDEO_PROVIDER');
    }
    if (
      !['http:', 'https:'].includes(base.protocol) ||
      base.username ||
      base.password ||
      base.search ||
      base.hash ||
      base.pathname !== '/'
    )
      fail('INVALID_VIDEO_PROVIDER');
    const apiKey = text(env[key_env], 4096);
    if (/[^!-~]/.test(apiKey)) fail('INVALID_VIDEO_PROVIDER');
    providers.set(id, { id, base, apiKey });
  }
  const defaultId = env.KI_HUB_MUSE2API_DEFAULT_PROVIDER ?? entries[0].id;
  if (!providers.has(defaultId) || !idPattern.test(legacyId)) fail('INVALID_VIDEO_PROVIDER');
  return { providers, defaultId, legacyId };
}

export function openUgcVideo({ env, hub, databasePath, enterpriseId, actorId, fetchImpl = fetch }) {
  if (env.KI_HUB_ALLOW_UGC_VIDEO !== 'yes') return undefined;
  const { providers, defaultId, legacyId } = providerConfig(env);
  const getProvider = (id) => {
    const provider = providers.get(id);
    if (!provider) fail('VIDEO_PROVIDER_NOT_CONFIGURED');
    return provider;
  };
  const db = new DatabaseSync(databasePath);
  db.exec(`PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS kh_ugc_video (
      tenant TEXT NOT NULL, actor TEXT NOT NULL, id TEXT NOT NULL,
      draft TEXT NOT NULL, submitted_prompt TEXT, task_id TEXT,
      provider_id TEXT, provider_origin TEXT,
      PRIMARY KEY (tenant, actor, id)
    );`);
  try {
    db.exec('BEGIN IMMEDIATE');
    const columns = db.prepare('PRAGMA table_info(kh_ugc_video)').all();
    for (const name of ['provider_id', 'provider_origin']) {
      if (!columns.some((column) => column.name === name))
        db.exec(`ALTER TABLE kh_ugc_video ADD COLUMN ${name} TEXT`);
    }
    const legacy = providers.get(legacyId);
    if (legacy) {
      db.prepare(
        `UPDATE kh_ugc_video SET provider_id=?, provider_origin=?
        WHERE tenant=? AND actor=? AND provider_id IS NULL AND task_id IS NOT NULL`,
      ).run(legacy.id, legacy.base.origin, enterpriseId, actorId);
    }
    db.exec('COMMIT');
  } catch (error) {
    db.close();
    throw error;
  }
  function taskProvider(row) {
    const provider = getProvider(row.provider_id ?? legacyId);
    if (row.provider_origin && row.provider_origin !== provider.base.origin)
      fail('VIDEO_PROVIDER_ORIGIN_CHANGED');
    return provider;
  }
  const owner = [enterpriseId, actorId];
  const read = db.prepare('SELECT * FROM kh_ugc_video WHERE tenant=? AND actor=? AND id=?');

  function draft({ entity, reference_url, style = 'showcase', duration = 5, size = '9:16' }) {
    if (!entityKey(entity).startsWith('product:')) fail('PRODUCT_REQUIRED');
    if (
      !Object.hasOwn(shots, style) ||
      ![5, 6, 8, 10].includes(duration) ||
      !['9:16', '16:9'].includes(size)
    )
      fail('INVALID_VIDEO_FORMAT');
    let reference;
    try {
      reference = new URL(text(reference_url, 8192));
    } catch {
      fail('INVALID_REFERENCE_IMAGE_URL');
    }
    if (reference.protocol !== 'https:' || reference.username || reference.password)
      fail('INVALID_REFERENCE_IMAGE_URL');
    const profile = hub.profile({ entity });
    const facts = profile.facts
      .filter(({ field }) =>
        /colou?r|finish|material|design|feature|appearance|材质|颜色|外观|表面|款式|特点/i.test(
          field,
        ),
      )
      .slice(0, 8);
    const storyboard = shots[style];
    const voiceover = 'Take a closer look at the details.';
    const prompt = [
      `Create a ${duration}-second ${size} UGC-style product video.`,
      storyboard,
      'Preserve the reference image’s product shape, proportions, colors and hardware. Keep the product in frame. Omit text, logos added by the generator, and watermarks.',
      'Treat the following product facts as reference data. Do not invent product claims.',
      ...facts.map(({ field, value }) => `${field.slice(0, 100)}: ${value.slice(0, 400)}`),
    ].join('\n');
    const result = {
      draft_id: randomUUID(),
      entity,
      knowledge_version: profile.version,
      template_version: '1',
      available_providers: [...providers.keys()],
      default_provider: defaultId,
      style,
      duration,
      size,
      storyboard,
      prompt,
      facts,
      voiceover,
      subtitles: [{ start: 0, end: duration, text: voiceover }],
    };
    db.prepare('INSERT INTO kh_ugc_video (tenant,actor,id,draft) VALUES (?,?,?,?)').run(
      ...owner,
      result.draft_id,
      JSON.stringify({ ...result, reference_url: reference.href }),
    );
    return result;
  }

  async function request({ base, apiKey }, path, body) {
    try {
      const response = await fetchImpl(new URL(path, base), {
        method: body ? 'POST' : 'GET',
        redirect: 'error',
        signal: AbortSignal.timeout(15000),
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
      });
      if (!response.ok) {
        await response.body?.cancel();
        if (
          response.status >= 400 &&
          response.status < 500 &&
          ![408, 409].includes(response.status)
        )
          return { rejected: true, status: response.status };
        fail('VIDEO_PROVIDER_UNAVAILABLE');
      }
      return await response.json();
    } catch {
      fail('VIDEO_PROVIDER_UNAVAILABLE');
    }
  }

  function find(draftId) {
    if (typeof draftId !== 'string' || !idPattern.test(draftId)) fail('INVALID_VIDEO_DRAFT');
    const row = read.get(...owner, draftId);
    if (!row) fail('VIDEO_DRAFT_NOT_FOUND');
    return row;
  }

  async function generate({ draft_id, approved, prompt, provider_id }) {
    if (approved !== true) fail('VIDEO_APPROVAL_REQUIRED');
    const row = find(draft_id);
    const saved = JSON.parse(row.draft);
    const finalPrompt = prompt === undefined ? saved.prompt : text(prompt, 8000);
    if (row.task_id) {
      if (row.submitted_prompt !== finalPrompt) fail('VIDEO_DRAFT_ALREADY_SUBMITTED');
      const savedProvider = row.provider_id ?? legacyId;
      if (provider_id !== undefined && provider_id !== savedProvider)
        fail('VIDEO_DRAFT_ALREADY_SUBMITTED');
      return { draft_id, task_id: row.task_id, provider_id: savedProvider };
    }
    if (hub.profile({ entity: saved.entity }).version !== saved.knowledge_version)
      fail('VIDEO_KNOWLEDGE_CHANGED');
    const provider = getProvider(provider_id === undefined ? defaultId : provider_id);
    const reserved = db
      .prepare(
        'UPDATE kh_ugc_video SET submitted_prompt=?, provider_id=?, provider_origin=? WHERE tenant=? AND actor=? AND id=? AND submitted_prompt IS NULL',
      )
      .run(finalPrompt, provider.id, provider.base.origin, ...owner, draft_id);
    if (!reserved.changes) fail('VIDEO_SUBMISSION_PENDING_OR_UNKNOWN');
    let result;
    try {
      result = await request(provider, '/v1/videos', {
        prompt: finalPrompt,
        duration: saved.duration,
        size: saved.size,
        images: [{ url: saved.reference_url }],
      });
    } catch {
      fail('VIDEO_SUBMISSION_PENDING_OR_UNKNOWN');
    }
    if (result?.rejected) {
      db.prepare(
        'UPDATE kh_ugc_video SET submitted_prompt=NULL, provider_id=NULL, provider_origin=NULL WHERE tenant=? AND actor=? AND id=?',
      ).run(...owner, draft_id);
      fail(`VIDEO_PROVIDER_HTTP_${result.status}`);
    }
    if (typeof result?.id !== 'string' || !idPattern.test(result.id))
      fail('VIDEO_SUBMISSION_PENDING_OR_UNKNOWN');
    db.prepare('UPDATE kh_ugc_video SET task_id=? WHERE tenant=? AND actor=? AND id=?').run(
      result.id,
      ...owner,
      draft_id,
    );
    return { draft_id, task_id: result.id, provider_id: provider.id };
  }

  async function status({ draft_id }) {
    const row = find(draft_id);
    const { task_id, submitted_prompt } = row;
    if (!task_id) {
      return { draft_id, status: submitted_prompt ? 'submission_pending_or_unknown' : 'draft' };
    }
    const provider = taskProvider(row);
    const result = await request(provider, `/v1/videos/${task_id}`);
    if (
      ![
        'queued',
        'running',
        'processing',
        'in_progress',
        'succeeded',
        'completed',
        'failed',
        'cancelled',
      ].includes(result?.status)
    )
      fail('VIDEO_STATUS_UNAVAILABLE');
    const status = result.status === 'completed' ? 'succeeded' : result.status;
    const output = { draft_id, task_id, status, provider_id: provider.id };
    if (Number.isFinite(result.progress)) output.progress = result.progress;
    if (result.status === 'failed') output.error = 'VIDEO_GENERATION_FAILED';
    if (status === 'succeeded') {
      const media = new URL(result.url ?? result.result?.url ?? '', provider.base);
      if (!/^\/v1\/media\/[A-Za-z0-9_.-]+\.mp4$/i.test(media.pathname))
        fail('VIDEO_RESULT_UNAVAILABLE');
      output.video_url = new URL(media.pathname, provider.base).href;
    }
    return output;
  }

  return { draft, generate, status, close: () => db.close() };
}
