import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createKnowledgeHub, integer, text } from './knowledge.mjs';
import { openHubOperations, backupDatabase, restoreDatabase } from './operations.mjs';
import { openUgcVideo } from './ugc.mjs';
import { createMcpDispatcher, runStdio } from './mcp.mjs';
const fail = (code) => {
  throw Object.assign(new Error(code), { code });
};
const numeric = (env, key, fallback, min, max) =>
  integer(env[key] == null ? fallback : Number(env[key]), min, max);
// Explicit opt-in: only confirmed fact strings and the query are sent to the fixed provider.
export function configuredEmbedder(env, operations, fetchImpl = fetch) {
  const model = env.KI_HUB_EMBED_MODEL,
    apiKey = env.KI_HUB_EMBED_KEY;
  if (!model && !apiKey) return undefined;
  text(model, 200);
  text(apiKey, 4096);
  if (env.KI_HUB_ALLOW_EXTERNAL_EMBEDDING !== 'yes') fail('EMBEDDING_CONSENT_REQUIRED');
  return async (input) => {
    if (
      !Array.isArray(input) ||
      input.length > 65 ||
      input.some((v) => typeof v !== 'string' || v.length > 1500)
    )
      fail('EMBEDDING_INPUT_LIMIT');
    operations.reserveEmbedding();
    const response = await fetchImpl('https://api.openai.com/v1/embeddings', {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(30000),
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, input }),
    });
    if (!response.ok) {
      await response.body?.cancel();
      fail('EMBEDDING_PROVIDER_FAILED');
    }
    const reader = response.body?.getReader();
    if (!reader) fail('INVALID_EMBEDDING');
    const chunks = [];
    let bytes = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.length;
        if (bytes > 12 * 1024 * 1024) fail('EMBEDDING_RESPONSE_LIMIT');
        chunks.push(value);
      }
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
    const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (
      !Array.isArray(data.data) ||
      data.data.length !== input.length ||
      new Set(data.data.map((d) => d.index)).size !== input.length ||
      data.data.some((d) => !Number.isInteger(d.index) || d.index < 0 || d.index >= input.length)
    )
      fail('INVALID_EMBEDDING');
    return data.data.sort((a, b) => a.index - b.index).map((r) => r.embedding);
  };
}
export async function runHub({
  args = process.argv.slice(2),
  env = process.env,
  input = process.stdin,
  output = process.stdout,
} = {}) {
  const [command = 'mcp', a, b] = args;
  const print = (value) => output.write(JSON.stringify(value) + '\n');
  if (command === 'backup') {
    print(backupDatabase(text(env.KI_DATABASE_PATH, 4096), text(a, 4096)));
    return;
  }
  if (command === 'restore') {
    print(restoreDatabase(text(a, 4096), text(b, 4096)));
    return;
  }
  if (!['mcp', 'tick', 'worker', 'metrics'].includes(command)) fail('INVALID_COMMAND');
  const role = env.KI_HUB_ROLE ?? 'reader';
  if (
    !['reader', 'requester', 'operator'].includes(role) ||
    (command !== 'mcp' && role !== 'operator')
  )
    fail('HUB_ROLE_FORBIDDEN');
  const actorId = text(env.KI_HUB_ACTOR_ID, 200);
  const [{ loadUnitConfig }, { createKnowledgeUnit }, { openJobStore }] = await Promise.all([
    import('../unit/config.mjs'),
    import('../unit/index.mjs'),
    import('../unit/jobs.mjs'),
  ]);
  const config = loadUnitConfig(env, { http: false });
  const jobs = openJobStore(config);
  let unit, operations, ugc;
  try {
    unit = createKnowledgeUnit({
      ...config,
      jobs,
      principal: { enterpriseId: config.enterpriseId, actorId },
    });
    operations = openHubOperations({
      ...config,
      actorId,
      unit,
      jobs,
      dailyLearn: numeric(env, 'KI_HUB_DAILY_LEARN', 5, 0, 100),
      dailyEmbed: numeric(env, 'KI_HUB_DAILY_EMBED', 20, 0, 1000),
    });
    if (command === 'mcp') {
      const embed = configuredEmbedder(env, operations);
      const hub = createKnowledgeHub({ unit, embed, maxFacts: embed ? 64 : 128 });
      if (role !== 'reader') ugc = openUgcVideo({ ...config, env, hub, actorId });
      await runStdio(
        createMcpDispatcher({ hub, operations, allowRequests: role !== 'reader', ugc }),
        input,
        output,
      );
    } else if (command === 'tick') {
      if (env.KI_HUB_AUTO_PLAN === 'yes') operations.discover();
      print(operations.tick());
    } else if (command === 'metrics') print(operations.metrics());
    else {
      let stop = false;
      let wake;
      const end = () => {
        stop = true;
        wake?.();
      };
      process.once('SIGINT', end);
      process.once('SIGTERM', end);
      try {
        while (!stop) {
          if (env.KI_HUB_AUTO_PLAN === 'yes') operations.discover();
          print(operations.tick());
          await new Promise((resolve) => {
            const timer = setTimeout(
              resolve,
              numeric(env, 'KI_HUB_INTERVAL_MS', 60000, 1000, 3600000),
            );
            wake = () => {
              clearTimeout(timer);
              resolve();
            };
          });
        }
      } finally {
        process.removeListener('SIGINT', end);
        process.removeListener('SIGTERM', end);
      }
    }
  } finally {
    ugc?.close();
    operations?.close();
    unit?.close();
    jobs.close();
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href)
  runHub().catch((e) => {
    process.stderr.write(
      JSON.stringify({
        error:
          typeof e?.code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(e.code)
            ? e.code
            : 'HUB_FAILED',
      }) + '\n',
    );
    process.exitCode = 1;
  });
