import { createHash } from 'node:crypto';
import { open, constants } from 'node:fs/promises';
import { resolve, isAbsolute } from 'node:path';
import { AdapterError, fetchJson, requireThat } from './http.mjs';

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const ENTERPRISE = /^[A-Za-z0-9][A-Za-z0-9_.:@+-]{0,199}$/;
const TOKEN = /^[A-Za-z0-9_-]{40,100}$/;
const SHA = /^[a-f0-9]{64}$/;
const MAX_MANIFEST = 3_000_000;
const jobId = (id) => {
  requireThat(typeof id === 'string' && UUID.test(id), 'INVALID_JOB_ID');
  return id;
};
export function operatorConfig(env) {
  let url;
  try { url = new URL(env.BUYERSITE_WORKER_URL || 'http://127.0.0.1:4319/'); }
  catch { throw new AdapterError('INVALID_WORKER_URL'); }
  requireThat(url.protocol === 'http:' && url.hostname === '127.0.0.1' &&
    url.pathname === '/' && !url.username && !url.password && !url.search && !url.hash, 'WORKER_MUST_BE_LOOPBACK');
  requireThat(ENTERPRISE.test(env.BUYERSITE_ENTERPRISE_ID || ''), 'ENTERPRISE_REQUIRED');
  requireThat(TOKEN.test(env.BUYERSITE_BRIDGE_TOKEN || ''), 'BRIDGE_TOKEN_INVALID');
  const jobDir = env.BUYERSITE_TRUSTED_JOB_DIR || null;
  requireThat(!jobDir || isAbsolute(jobDir), 'TRUSTED_JOB_DIR_MUST_BE_ABSOLUTE');
  return { origin: url.origin, enterpriseId: env.BUYERSITE_ENTERPRISE_ID,
    token: env.BUYERSITE_BRIDGE_TOKEN, jobDir };
}

// The directory is provisioned by the trusted host/operator, not by the model.
// Never accept a caller-supplied path, enterprise ID, URL, or source payload.
async function readManifest(dir, id) {
  requireThat(dir, 'BUILD_QUEUE_NOT_CONFIGURED');
  let handle;
  try {
    // Require no-follow support instead of silently accepting symbolic links.
    requireThat(typeof constants.O_NOFOLLOW === 'number' && constants.O_NOFOLLOW !== 0, 'NOFOLLOW_UNSUPPORTED');
    handle = await open(resolve(dir, jobId(id) + '.json'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = await handle.stat();
    requireThat(stat.isFile() && stat.size <= MAX_MANIFEST, 'INVALID_TRUSTED_MANIFEST');
    const buffer = Buffer.alloc(MAX_MANIFEST + 1);
    let size = 0;
    while (size < buffer.length) {
      const { bytesRead } = await handle.read(buffer, size, buffer.length - size, null);
      if (!bytesRead) break;
      size += bytesRead;
    }
    requireThat(size <= MAX_MANIFEST, 'INVALID_TRUSTED_MANIFEST');
    return JSON.parse(buffer.subarray(0, size).toString('utf8'));
  } catch (error) {
    if (error instanceof AdapterError) throw error;
    throw new AdapterError('TRUSTED_MANIFEST_UNAVAILABLE');
  } finally {
    await handle?.close();
  }
}
export function validateManifest(body, id, enterpriseId) {
  requireThat(body && typeof body === 'object' && !Array.isArray(body) &&
    Object.keys(body).every((k) => ['job', 'sourceBytesBase64'].includes(k)), 'INVALID_TRUSTED_MANIFEST');
  const job = body.job, encoded = body.sourceBytesBase64;
  requireThat(job?.id === jobId(id) && job.enterpriseId === enterpriseId && job.outputKind === 'site' &&
    typeof job.sourceHash === 'string' && SHA.test(job.sourceHash), 'SITE_JOB_BINDING_REQUIRED');
  requireThat(typeof encoded === 'string' && encoded.length <= 2_700_000, 'SOURCE_BYTES_REQUIRED');
  const bytes = Buffer.from(encoded, 'base64');
  requireThat(bytes.length > 0 && bytes.length <= 2_000_000 && bytes.toString('base64') === encoded,
    'SOURCE_BYTES_REQUIRED');
  requireThat(createHash('sha256').update(bytes).digest('hex') === job.sourceHash, 'STUDIO_SOURCE_CHANGED');
  return { job, sourceBytesBase64: encoded };
}
export function createOperatorTools(config, fetchFn = fetch, loadManifest = readManifest) {
  const call = (path, method = 'GET', body) => fetchJson(config.origin + path, {
    method, headers: { 'x-magazine-bridge': config.token, 'x-enterprise-id': config.enterpriseId,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }, fetchFn, 8_000_000);
  function project(job) {
    requireThat(job?.enterpriseId === config.enterpriseId && UUID.test(job.id || '') &&
      job.outputKind === 'site' && ['QUEUED', 'BUILDING', 'READY', 'FAILED'].includes(job.state) &&
      job.publication === 'BLOCKED', 'INVALID_WORKER_JOB');
    return { id: job.id, outputKind: 'site', state: job.state, createdAt: job.createdAt,
      updatedAt: job.updatedAt, sourceHash: job.sourceHash, revision: job.revision ?? null,
      artifactHash: job.artifactHash ?? null, publication: 'BLOCKED',
      previewPath: job.state === 'READY' ? '/api/magazines/site-jobs/' + job.id + '/preview/' : null,
      visualReview: job.visualReview ?? null, error: job.error ?? null };
  }
  const get = async (id) => {
    const job = project(await call('/site-jobs/' + jobId(id)));
    requireThat(job.id === id, 'INVALID_WORKER_JOB');
    return job;
  };
  return {
    async list_site_jobs({ limit = 20 } = {}) {
      requireThat(Number.isInteger(limit) && limit >= 1 && limit <= 50, 'INVALID_LIMIT');
      const jobs = await call('/site-jobs');
      requireThat(Array.isArray(jobs) && jobs.length <= 10000, 'INVALID_WORKER_JOB_LIST');
      const projected = jobs.map(project).sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
      return { total: projected.length, jobs: projected.slice(0, limit), publication: 'BLOCKED' };
    },
    async get_site_job({ job_id }) { return get(job_id); },
    async get_site_visual_review({ job_id }) {
      const job = await get(job_id);
      requireThat(job.state === 'READY' && SHA.test(job.artifactHash || ''), 'PREVIEW_NOT_READY');
      const review = await call('/site-jobs/' + job_id + '/visual-review');
      requireThat(review?.artifact_sha256 === job.artifactHash && review.publication === 'BLOCKED', 'VISUAL_REVIEW_STALE');
      return { job_id, review, publication: 'BLOCKED' };
    },
    async queue_private_site_build({ job_id, confirm_private_build }) {
      requireThat(confirm_private_build === true, 'PRIVATE_BUILD_CONFIRMATION_REQUIRED');
      requireThat(config.jobDir, 'BUILD_QUEUE_NOT_CONFIGURED');
      const manifest = validateManifest(await loadManifest(config.jobDir, jobId(job_id)), job_id, config.enterpriseId);
      const result = project(await call('/site-jobs', 'POST', manifest));
      requireThat(result.id === job_id, 'INVALID_WORKER_JOB');
      return result;
    },
  };
}
