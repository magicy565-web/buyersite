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

export function openUgcVideo({ env, hub, databasePath, enterpriseId, actorId, fetchImpl = fetch }) {
  if (env.KI_HUB_ALLOW_UGC_VIDEO !== 'yes') return undefined;
  const base = new URL(text(env.KI_HUB_MUSE2API_URL, 2048));
  if (
    !['http:', 'https:'].includes(base.protocol) ||
    base.username ||
    base.password ||
    base.search ||
    base.hash ||
    base.pathname !== '/'
  )
    fail('INVALID_VIDEO_PROVIDER');
  const apiKey = text(env.KI_HUB_MUSE2API_KEY, 4096);
  const db = new DatabaseSync(databasePath);
  db.exec(`PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS kh_ugc_video (
      tenant TEXT NOT NULL, actor TEXT NOT NULL, id TEXT NOT NULL,
      draft TEXT NOT NULL, submitted_prompt TEXT, task_id TEXT,
      PRIMARY KEY (tenant, actor, id)
    );`);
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

  async function request(path, body) {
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
        if (response.status >= 400 && response.status < 500)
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

  async function generate({ draft_id, approved, prompt }) {
    if (approved !== true) fail('VIDEO_APPROVAL_REQUIRED');
    const row = find(draft_id);
    const saved = JSON.parse(row.draft);
    const finalPrompt = prompt === undefined ? saved.prompt : text(prompt, 8000);
    if (row.task_id) {
      if (row.submitted_prompt !== finalPrompt) fail('VIDEO_DRAFT_ALREADY_SUBMITTED');
      return { draft_id, task_id: row.task_id };
    }
    if (hub.profile({ entity: saved.entity }).version !== saved.knowledge_version)
      fail('VIDEO_KNOWLEDGE_CHANGED');
    const reserved = db
      .prepare(
        'UPDATE kh_ugc_video SET submitted_prompt=? WHERE tenant=? AND actor=? AND id=? AND submitted_prompt IS NULL',
      )
      .run(finalPrompt, ...owner, draft_id);
    if (!reserved.changes) fail('VIDEO_SUBMISSION_PENDING_OR_UNKNOWN');
    let result;
    try {
      result = await request('/v1/videos', {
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
        'UPDATE kh_ugc_video SET submitted_prompt=NULL WHERE tenant=? AND actor=? AND id=?',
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
    return { draft_id, task_id: result.id };
  }

  async function status({ draft_id }) {
    const { task_id, submitted_prompt } = find(draft_id);
    if (!task_id) {
      return { draft_id, status: submitted_prompt ? 'submission_pending_or_unknown' : 'draft' };
    }
    const result = await request(`/v1/videos/${task_id}`);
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
    const output = { draft_id, task_id, status };
    if (Number.isFinite(result.progress)) output.progress = result.progress;
    if (result.status === 'failed') output.error = 'VIDEO_GENERATION_FAILED';
    if (status === 'succeeded') {
      const media = new URL(result.url ?? result.result?.url ?? '', base);
      if (!/^\/v1\/media\/[A-Za-z0-9_.-]+\.mp4$/i.test(media.pathname))
        fail('VIDEO_RESULT_UNAVAILABLE');
      output.video_url = new URL(media.pathname, base).href;
    }
    return output;
  }

  return { draft, generate, status, close: () => db.close() };
}
