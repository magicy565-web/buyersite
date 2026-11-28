import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadUnitConfig } from './config.mjs';
import { createUnitServer } from './server.mjs';
import { createKnowledgeUnit } from './index.mjs';
import { openJobStore } from './jobs.mjs';
import { createUnitWorker } from './worker.mjs';
import { KnowledgeError } from '../agent/contracts.mjs';

export async function startUnit({ mode = 'start', env = process.env } = {}) {
  if (!['start', 'serve', 'worker'].includes(mode))
    throw new KnowledgeError('INVALID_MODE', 'Use start, serve, or worker');
  const config = loadUnitConfig(env, { http: mode !== 'worker' });
  const jobs = openJobStore(config);
  let service;
  let worker;
  let url;
  try {
    if (config.library && !jobs.listSchedules().some((row) => row.id === 'library-sync'))
      jobs.putSchedule({
        id: 'library-sync',
        kind: 'sync',
        args: {},
        intervalMs: config.intervalMs,
      });
    if (mode !== 'worker') {
      service = createUnitServer({ ...config, jobs });
      url = await service.listen(config);
    }
    if (mode !== 'serve') {
      const createUnit = ({ writeGuard } = {}) =>
        createKnowledgeUnit({
          ...config,
          jobs,
          writeGuard,
          principal: { enterpriseId: config.enterpriseId, actorId: config.workerActorId },
        });
      const bootstrap = createUnit();
      try {
        bootstrap.importLegacyEntities();
      } finally {
        bootstrap.close();
      }
      worker = createUnitWorker({
        jobs,
        createUnit,
        workerId: `${config.workerActorId}:${process.pid}`,
        leaseMs: config.leaseMs,
        pollMs: config.pollMs,
      });
      worker.start();
    }
    return {
      url,
      jobs,
      worker,
      service,
      async close() {
        await worker?.stop({ wait: true, timeoutMs: 10_000 });
        await service?.close();
        jobs.close();
      },
    };
  } catch (error) {
    await worker?.stop({ wait: false });
    await service?.close();
    jobs.close();
    throw error;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  startUnit({ mode: process.argv[2] || 'start' })
    .then((runtime) => {
      process.stdout.write(
        JSON.stringify({
          service: 'buyersite-knowledge-unit',
          status: 'started',
          ...(runtime.url ? { url: runtime.url } : {}),
        }) + '\n',
      );
      let stopping = false;
      const shutdown = async () => {
        if (stopping) return;
        stopping = true;
        await runtime.close();
        process.exit(0);
      };
      process.once('SIGINT', shutdown);
      process.once('SIGTERM', shutdown);
    })
    .catch((error) => {
      process.stderr.write(
        JSON.stringify({
          error: error instanceof KnowledgeError ? error.code : 'START_FAILED',
          message:
            error instanceof KnowledgeError
              ? error.message
              : 'Check the private runtime configuration',
        }) + '\n',
      );
      process.exitCode = 1;
    });
}
