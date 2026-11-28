import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { prepareBrochure } from '../agent/brochure.mjs';
import { requireText, KnowledgeError } from '../agent/contracts.mjs';
import { importBrochure, brochureStatus } from './brochure.mjs';
import { loadUnitConfig } from './config.mjs';
import { createKnowledgeUnit } from './index.mjs';
import { openJobStore } from './jobs.mjs';

export async function runBrochure({
  args = process.argv.slice(2),
  env = process.env,
  output = process.stdout,
  signal,
} = {}) {
  const [command, input, destination, batch] = args;
  if (command === 'prepare' && args.length >= 3 && args.length <= 4) {
    const result = await prepareBrochure({
      path: input,
      outputDir: destination,
      batchPages: batch === undefined ? 8 : Number(batch),
      python: env.KI_PYTHON || 'python3',
      signal,
    });
    output.write(JSON.stringify(result) + '\n');
    return result;
  }
  if (!['import', 'status'].includes(command) || args.length !== 2)
    throw new KnowledgeError(
      'INVALID_COMMAND',
      'Use prepare <pdf> <new-directory> [pages-per-part], import <directory>, or status <directory>',
    );
  const actorId = requireText(env.KI_ACTOR_ID, 'KI_ACTOR_ID', 200);
  const config = loadUnitConfig(env, { http: false });
  const jobs = openJobStore(config);
  let unit;
  try {
    unit = createKnowledgeUnit({
      ...config,
      jobs,
      principal: { enterpriseId: config.enterpriseId, actorId },
    });
    const operation = command === 'import' ? importBrochure : brochureStatus;
    const result = await operation({
      unit,
      directory: input,
      python: config.parserOptions.python,
      signal,
    });
    output.write(JSON.stringify(result) + '\n');
    return result;
  } finally {
    unit?.close();
    jobs.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  runBrochure({ signal: controller.signal })
    .catch((error) => {
      process.stderr.write(
        JSON.stringify({
          error: /^[A-Z][A-Z0-9_]{0,79}$/.test(error?.code) ? error.code : 'BROCHURE_FAILED',
          message:
            'The private brochure operation did not complete; check inputs and host configuration. Queued parts can be resumed with the same import command.',
        }) + '\n',
      );
      process.exitCode = 1;
    })
    .finally(() => {
      process.removeListener('SIGINT', stop);
      process.removeListener('SIGTERM', stop);
    });
}
