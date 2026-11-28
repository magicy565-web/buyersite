import { readFileSync, writeFileSync, statSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { createOpenAIProvider } from '../agent/provider.mjs';
import { runEvaluation } from './evaluation.mjs';

const args = process.argv.slice(2);
const options = {};
for (let i = 0; i < args.length; i += 2) {
  if (
    !['--mode', '--fixtures', '--output'].includes(args[i]) ||
    !args[i + 1] ||
    Object.hasOwn(options, args[i])
  )
    throw new Error(
      'Use --mode fixture|configured_provider, --fixtures labelled.json and/or --output report.json',
    );
  options[args[i]] = args[i + 1];
}
let fixtures;
if (options['--fixtures']) {
  if (statSync(options['--fixtures']).size > 5 * 1024 * 1024)
    throw new Error('Fixture data exceeds 5 MiB');
  fixtures = JSON.parse(readFileSync(options['--fixtures'], 'utf8'));
}
const mode = options['--mode'] ?? 'fixture';
const provider =
  mode === 'configured_provider' && process.env.KI_MODEL && process.env.KI_OPENAI_API_KEY
    ? createOpenAIProvider({ model: process.env.KI_MODEL, apiKey: process.env.KI_OPENAI_API_KEY })
    : undefined;
const report = await runEvaluation({ mode, fixtures, provider });
const json = JSON.stringify(report, null, 2) + '\n';
if (options['--output']) {
  const path = resolve(options['--output']);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, json, { mode: 0o600 });
} else process.stdout.write(json);
if (report.passed !== report.fixture_count) process.exitCode = 1;
