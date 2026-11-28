import { readFileSync } from 'node:fs';
import { openOemRegistry } from './registry.mjs';

try {
  const [action, file] = process.argv.slice(2);
  if (!['register','review','inspect'].includes(action) || !file || !process.env.KI_DATABASE_PATH) throw Error('INVALID_COMMAND');
  const input = JSON.parse(readFileSync(file, 'utf8'));
  const registry = openOemRegistry({ databasePath: process.env.KI_DATABASE_PATH,
    enterpriseId: process.env.KI_ENTERPRISE_ID, actorId: process.env.KI_ACTOR_ID });
  try {
    const result = action === 'inspect' ? registry.inspect(input.pair_id) : registry[action](input);
    console.log(JSON.stringify(result, null, 2));
  } finally { registry.close(); }
} catch (error) { console.error(error.code || 'OEM_COMMAND_FAILED'); process.exitCode = 1; }
