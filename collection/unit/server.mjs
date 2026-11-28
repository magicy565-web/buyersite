import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { createHash, timingSafeEqual } from 'node:crypto';
import { KnowledgeError, requireText } from '../agent/contracts.mjs';
import { openJobStore } from './jobs.mjs';
import { createKnowledgeUnit } from './index.mjs';
import { openapi } from './openapi.mjs';

const hash = (value) => createHash('sha256').update(value).digest();
const levels = { viewer: 0, operator: 1, reviewer: 2 };
const securityHeaders = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy':
    "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
};
async function readJSON(request, maxBytes) {
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers['content-type'] ?? ''))
    throw new KnowledgeError('CONTENT_TYPE_REQUIRED', 'Use application/json');
  if (Number(request.headers['content-length']) > maxBytes)
    throw new KnowledgeError('BODY_TOO_LARGE', 'The request exceeds its byte limit');
  const chunks = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > maxBytes)
      throw new KnowledgeError('BODY_TOO_LARGE', 'The request exceeds its byte limit');
    chunks.push(chunk);
  }
  let value;
  try {
    value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new KnowledgeError('INVALID_JSON', 'The request body must be JSON');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new KnowledgeError('INVALID_JSON', 'Use a JSON object');
  for (const key of [
    'principal',
    'enterpriseId',
    'enterprise_id',
    'actorId',
    'actor_id',
    'databasePath',
    'provider',
    'library',
  ])
    if (Object.hasOwn(value, key))
      throw new KnowledgeError(
        'HOST_CONFIGURATION_FORBIDDEN',
        'Identity and services are configured by the host',
      );
  return value;
}

function versionMatches(value, version) {
  if (typeof value !== 'string') return false;
  return value.split(',').some((item) => {
    const tag = item.trim();
    return tag === '*' || tag.replace(/^W\//, '') === `"${version}"`;
  });
}

function queryBoolean(value, name, fallback = false) {
  if (value === undefined) return fallback;
  if (value === 'true') return true;
  if (value === 'false') return false;
  throw new KnowledgeError('INVALID_INPUT', `${name} must be true or false`);
}

function queryInteger(value, name, fallback, minimum, maximum = Number.MAX_SAFE_INTEGER) {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (
    !/^[0-9]+$/.test(value) ||
    !Number.isSafeInteger(parsed) ||
    parsed < minimum ||
    parsed > maximum
  )
    throw new KnowledgeError(
      'INVALID_INPUT',
      `${name} must be an integer between ${minimum} and ${maximum}`,
    );
  return parsed;
}

/** A private HTTP/UI server. Never derives an enterprise or actor from request data. */
export function createUnitServer({
  databasePath,
  enterpriseId,
  tokens,
  library,
  provider,
  parserOptions,
  requirements,
  freshnessMs,
  publicOrigin,
  workerActorId = 'knowledge-worker',
  jobs: suppliedJobs,
} = {}) {
  requireText(enterpriseId, 'enterpriseId', 200);
  if (!Array.isArray(tokens) || !tokens.length || tokens.length > 100)
    throw new KnowledgeError('TOKENS_REQUIRED', 'Configure one to 100 access tokens');
  const credentials = tokens.map(({ token, actorId, role }) => {
    requireText(token, 'token', 4096);
    requireText(actorId, 'actorId', 200);
    if (token.length < 32 || !Object.hasOwn(levels, role))
      throw new KnowledgeError(
        'INVALID_TOKEN_CONFIG',
        'Tokens need at least 32 characters and a valid role',
      );
    return { digest: hash(token), actorId, role };
  });
  if (new Set(credentials.map((row) => row.digest.toString('hex'))).size !== credentials.length)
    throw new KnowledgeError('INVALID_TOKEN_CONFIG', 'Every credential must be unique');
  let configuredOrigin;
  if (publicOrigin) {
    const url = new URL(publicOrigin);
    if (
      url.username ||
      url.password ||
      url.pathname !== '/' ||
      url.search ||
      url.hash ||
      (url.protocol !== 'https:' &&
        !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))
    )
      throw new KnowledgeError('INVALID_ORIGIN', 'Use an HTTPS origin or a loopback HTTP origin');
    configuredOrigin = url.origin;
  }
  const jobs = suppliedJobs ?? openJobStore({ databasePath, enterpriseId });
  const options = {
    databasePath,
    library,
    provider,
    parserOptions,
    requirements,
    freshnessMs,
    jobs,
  };
  const createUnit = ({ actorId = workerActorId, writeGuard } = {}) =>
    createKnowledgeUnit({ ...options, principal: { enterpriseId, actorId }, writeGuard });
  const bootstrap = createUnit();
  try {
    bootstrap.importLegacyEntities();
  } finally {
    bootstrap.close();
  }
  const files = new Map([
    ['/', ['index.html', 'text/html; charset=utf-8']],
    ['/index.html', ['index.html', 'text/html; charset=utf-8']],
    ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
    ['/style.css', ['style.css', 'text/css; charset=utf-8']],
  ]);
  let inFlightUploads = 0;
  const server = createServer(async (request, response) => {
    let unit;
    const send = (status, value, headers = {}) => {
      if (response.destroyed || response.writableEnded) return;
      response.writeHead(status, {
        ...securityHeaders,
        'Content-Type': 'application/json; charset=utf-8',
        ...(status === 413 ? { Connection: 'close' } : {}),
        ...headers,
      });
      response.end(status === 304 ? undefined : JSON.stringify(value));
    };
    try {
      if (!request.url?.startsWith('/') || request.url.startsWith('//'))
        throw new KnowledgeError('INVALID_URL', 'Use a relative request path');
      const address = server.address();
      const port = typeof address === 'object' ? address?.port : 0;
      const allowedHosts = new Set([
        `127.0.0.1:${port}`,
        `localhost:${port}`,
        `[::1]:${port}`,
        ...(configuredOrigin ? [new URL(configuredOrigin).host] : []),
      ]);
      if (!allowedHosts.has(request.headers.host))
        throw new KnowledgeError('ORIGIN_FORBIDDEN', 'This host is not configured');
      const requestOrigin =
        configuredOrigin && new URL(configuredOrigin).host === request.headers.host
          ? configuredOrigin
          : `http://${request.headers.host}`;
      if (request.headers.origin && request.headers.origin !== requestOrigin)
        throw new KnowledgeError('ORIGIN_FORBIDDEN', 'Cross-origin requests are not allowed');
      const url = new URL(request.url, 'http://localhost');
      if (request.method === 'GET' && url.pathname === '/healthz')
        return send(200, { ok: true, service: 'buyersite-knowledge-unit', api_version: '1.0' });
      if (request.method === 'GET' && files.has(url.pathname)) {
        const [name, type] = files.get(url.pathname);
        response.writeHead(200, { ...securityHeaders, 'Content-Type': type });
        response.end(await readFile(new URL(`./ui/${name}`, import.meta.url)));
        return;
      }
      const token = /^Bearer ([^\s]+)$/i.exec(request.headers.authorization ?? '')?.[1];
      const digest = hash(token ?? '');
      const credential = credentials.find((item) => timingSafeEqual(item.digest, digest));
      if (!token || !credential) {
        send(
          401,
          {
            ok: false,
            error: { code: 'UNAUTHENTICATED', message: 'A valid access token is required' },
          },
          { 'WWW-Authenticate': 'Bearer' },
        );
        return;
      }
      const requireRole = (role) => {
        if (levels[credential.role] < levels[role])
          throw new KnowledgeError('FORBIDDEN', 'This role cannot perform this action');
      };
      const query = Object.fromEntries(url.searchParams);
      unit = createUnit({ actorId: credential.actorId });
      let result;
      if (request.method === 'GET') {
        switch (url.pathname) {
          case '/v1/session':
            result = {
              enterpriseId,
              actorId: credential.actorId,
              role: credential.role,
              capabilities: unit.capabilities(),
            };
            break;
          case '/v1/overview':
            result = unit.overview();
            break;
          case '/v1/entities':
            result = { items: unit.entities() };
            break;
          case '/v1/knowledge':
            result = unit.knowledge(query.entity);
            break;
          case '/v1/knowledge/export': {
            result = unit.consumerKnowledge(query.entity);
            const etag = `W/"${result.version}"`;
            if (versionMatches(request.headers['if-none-match'], result.version)) {
              send(304, null, { ETag: etag });
              return;
            }
            send(200, { ok: true, data: result }, { ETag: etag });
            return;
          }
          case '/v1/questions':
            result = unit.questions(query.entity, {
              limit: queryInteger(query.limit, 'limit', 100, 1, 100),
              offset: queryInteger(query.offset, 'offset', 0, 0),
            });
            break;
          case '/v1/sources':
            result = { items: unit.sourceRows() };
            break;
          case '/v1/source':
            result = unit.inspectSource({
              ...query,
              source_id: requireText(query.source_id, 'source_id', 256),
              revision: requireText(query.revision, 'revision', 128),
            });
            break;
          case '/v1/classifications':
            result = { items: unit.classifications() };
            break;
          case '/v1/conversation':
            result = unit.conversation(query.entity);
            break;
          case '/v1/plan':
            result = unit.plan();
            break;
          case '/v1/profiles':
            result = { items: unit.profiles({ type: query.type }) };
            break;
          case '/v1/graph/predicates':
            result = { items: unit.graphPredicates() };
            break;
          case '/v1/graph':
            result = unit.graph.read({
              entity: query.entity,
              includeCandidates: queryBoolean(query.includeCandidates, 'includeCandidates'),
              includeHistory: queryBoolean(query.includeHistory, 'includeHistory'),
              limit: queryInteger(query.limit, 'limit', 100, 1, 100),
              offset: queryInteger(query.offset, 'offset', 0, 0, 5000),
              entity_offset: queryInteger(query.entity_offset, 'entity_offset', 0, 0, 1000),
            });
            break;
          case '/v1/interviews':
            requireRole('operator');
            result = {
              items: unit.interview.listSessions({
                entity: query.entity,
                limit: queryInteger(query.limit, 'limit', 30, 1, 100),
              }),
            };
            break;
          case '/v1/interview':
            requireRole('operator');
            result = unit.interview.getSession({
              session_id: requireText(query.session_id, 'session_id', 200),
            });
            break;
          case '/v1/interview/memory':
            requireRole('operator');
            result = await unit.interview.learningMemory({
              session_id: requireText(query.session_id, 'session_id', 200),
            });
            break;
          case '/v1/diagnostics':
            result = unit.diagnostics();
            break;
          case '/v1/evaluation':
            result = unit.evaluation();
            break;
          case '/v1/jobs':
            result = {
              items: jobs.listJobs().map((row) => ({ ...row, error_code: row.last_error_code })),
            };
            break;
          case '/v1/jobs/events':
            result = { items: jobs.listEvents({ jobId: query.id }) };
            break;
          case '/v1/schedules':
            result = {
              items: jobs.listSchedules().map((row) => ({ ...row, intervalMs: row.interval_ms })),
            };
            break;
          case '/v1/audit':
            requireRole('reviewer');
            result = unit.audit();
            break;
          case '/v1/openapi.json':
            result = openapi;
            break;
          default:
            throw new KnowledgeError('NOT_FOUND', 'Route not found');
        }
      } else if (request.method === 'DELETE' && url.pathname === '/v1/schedules') {
        requireRole('operator');
        result = jobs.removeSchedule(query.id);
      } else if (request.method === 'POST') {
        const reviewerPaths = [
          '/v1/review',
          '/v1/answer',
          '/v1/defer',
          '/v1/resume',
          '/v1/supplement',
          '/v1/graph/review',
        ];
        requireRole(reviewerPaths.includes(url.pathname) ? 'reviewer' : 'operator');
        if (url.pathname === '/v1/uploads') {
          if (inFlightUploads >= 2)
            throw new KnowledgeError(
              'UPLOAD_BUSY',
              'Two uploads are already being processed; retry shortly',
            );
          inFlightUploads++;
          try {
            result = await unit.upload(await readJSON(request, 35 * 1024 * 1024));
          } finally {
            inFlightUploads--;
          }
        } else {
          const body = await readJSON(request, 256 * 1024);
          switch (url.pathname) {
            case '/v1/entities':
              result = unit.registerEntity(body);
              break;
            case '/v1/graph/propose':
              result = unit.graph.propose(body);
              break;
            case '/v1/graph/review':
              result = unit.graph.review(body);
              break;
            case '/v1/interviews':
              result = await unit.interview.createSession(body);
              break;
            case '/v1/interview/advance':
              result = await unit.interview.advance(body);
              break;
            case '/v1/interview/reply':
              result = await unit.interview.reply(body);
              break;
            case '/v1/interview/pause':
              result = await unit.interview.pause(body);
              break;
            case '/v1/interview/resume':
              result = await unit.interview.resume(body);
              break;
            case '/v1/interview/feedback':
              result = await unit.interview.feedback(body);
              break;
            case '/v1/source/retire':
              result = unit.retire(body);
              break;
            case '/v1/source/assign':
              result = unit.assignSource(body);
              break;
            case '/v1/classifications/resolve':
              result = unit.resolveClassification(body);
              break;
            case '/v1/review':
              result = unit.review(body);
              break;
            case '/v1/answer':
              result = unit.answer(body);
              break;
            case '/v1/defer':
              result = unit.defer(body);
              break;
            case '/v1/resume':
              result = unit.resume(body);
              break;
            case '/v1/supplement':
              result = unit.supplement(body);
              break;
            case '/v1/jobs':
              result = jobs.enqueue({
                kind: body.kind,
                args: body.args ?? {},
                idempotencyKey: `request:${hash(JSON.stringify([credential.actorId, requireText(body.request_id, 'request_id', 150)])).toString('hex')}`,
              });
              break;
            case '/v1/jobs/cancel':
              result = jobs.cancel(body.id);
              break;
            case '/v1/jobs/retry':
              result = jobs.retry(body.id);
              break;
            case '/v1/schedules':
              result = jobs.putSchedule(body);
              break;
            default:
              throw new KnowledgeError('NOT_FOUND', 'Route not found');
          }
        }
      } else throw new KnowledgeError('NOT_FOUND', 'Route not found');
      send(200, { ok: true, data: result });
    } catch (error) {
      const code = error instanceof KnowledgeError ? error.code : 'INTERNAL_ERROR';
      const status = ['FORBIDDEN', 'ORIGIN_FORBIDDEN'].includes(code)
        ? 403
        : /NOT_FOUND$/.test(code)
          ? 404
          : code === 'BODY_TOO_LARGE'
            ? 413
            : code === 'UPLOAD_BUSY'
              ? 429
              : code === 'INTERNAL_ERROR'
                ? 500
                : 400;
      send(status, {
        ok: false,
        error: {
          code,
          message:
            error instanceof KnowledgeError
              ? error.message
              : 'The operation could not be completed',
        },
      });
    } finally {
      unit?.close();
    }
  });
  server.requestTimeout = 30_000;
  server.headersTimeout = 10_000;
  server.maxHeadersCount = 50;
  return {
    server,
    jobs,
    createWorkerUnit: createUnit,
    async listen({ host = '127.0.0.1', port = 4318 } = {}) {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          server.removeListener('error', reject);
          resolve();
        });
      });
      return `http://${host === '0.0.0.0' ? '127.0.0.1' : host === '::' ? '[::1]' : host}:${server.address().port}`;
    },
    async close() {
      if (server.listening)
        await new Promise((resolve) => {
          server.close(resolve);
          server.closeIdleConnections();
        });
      if (!suppliedJobs) jobs.close();
    },
  };
}
