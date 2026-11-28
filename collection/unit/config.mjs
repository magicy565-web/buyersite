import { readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { createEnterpriseLibraryAdapter } from '../agent/library.mjs';
import { createOpenAIProvider } from '../agent/provider.mjs';
import { KnowledgeError, requireText } from '../agent/contracts.mjs';

function number(value, fallback, label, min, max) {
  const parsed = value == null || value === '' ? fallback : Number(value);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max)
    throw new KnowledgeError(
      'INVALID_CONFIG',
      `${label} must be an integer between ${min} and ${max}`,
    );
  return parsed;
}
function configFile(path) {
  const size = statSync(path).size;
  if (size > 256 * 1024)
    throw new KnowledgeError(
      'CONFIG_TOO_LARGE',
      'Configuration files must be smaller than 256 KiB',
    );
  return JSON.parse(readFileSync(path, 'utf8'));
}

export function loadUnitConfig(env = process.env, { http = true } = {}) {
  const enterpriseId = requireText(env.KI_ENTERPRISE_ID, 'KI_ENTERPRISE_ID', 200);
  const databasePath = resolve(requireText(env.KI_DATABASE_PATH, 'KI_DATABASE_PATH', 4096));
  if (Boolean(env.KI_MODEL) !== Boolean(env.KI_OPENAI_API_KEY))
    throw new KnowledgeError(
      'INCOMPLETE_PROVIDER_CONFIG',
      'Configure both KI_MODEL and KI_OPENAI_API_KEY',
    );
  const glossary = env.KI_GLOSSARY_FILE ? configFile(env.KI_GLOSSARY_FILE) : [];
  const provider = env.KI_MODEL
    ? createOpenAIProvider({
        apiKey: env.KI_OPENAI_API_KEY,
        model: env.KI_MODEL,
        visionModel: env.KI_VISION_MODEL,
        transcriptionModel: env.KI_TRANSCRIPTION_MODEL,
        language: env.KI_LANGUAGE,
        glossary,
        pricing: env.KI_PRICING_FILE ? configFile(env.KI_PRICING_FILE) : undefined,
        transcriptionResponseFormat: env.KI_TRANSCRIPTION_FORMAT || 'json',
        transcriptionTimestampGranularities: env.KI_TRANSCRIPTION_TIMESTAMPS
          ? env.KI_TRANSCRIPTION_TIMESTAMPS.split(',').map((value) => value.trim())
          : [],
      })
    : undefined;
  const library = env.KI_LIBRARY_ORIGIN
    ? createEnterpriseLibraryAdapter({
        baseUrl: env.KI_LIBRARY_ORIGIN,
        enterpriseId,
        headers: env.KI_LIBRARY_TOKEN ? { Authorization: `Bearer ${env.KI_LIBRARY_TOKEN}` } : {},
      })
    : undefined;
  const tokens = http
    ? env.KI_TOKENS_FILE
      ? configFile(env.KI_TOKENS_FILE)
      : env.KI_ACCESS_TOKENS
        ? JSON.parse(env.KI_ACCESS_TOKENS)
        : null
    : undefined;
  if (http && !tokens)
    throw new KnowledgeError('TOKENS_REQUIRED', 'Set KI_TOKENS_FILE or KI_ACCESS_TOKENS');
  const intervalMs = number(
    env.KI_SYNC_INTERVAL_MS,
    60_000,
    'KI_SYNC_INTERVAL_MS',
    1000,
    86_400_000,
  );
  const freshnessMs = number(env.KI_FRESHNESS_MS, 300_000, 'KI_FRESHNESS_MS', 1000, 86_400_000);
  return {
    databasePath,
    enterpriseId,
    tokens,
    provider,
    library,
    freshnessMs,
    workerActorId: requireText(
      env.KI_WORKER_ACTOR_ID || 'knowledge-worker',
      'KI_WORKER_ACTOR_ID',
      200,
    ),
    parserOptions: {
      ...(env.KI_PYTHON ? { python: env.KI_PYTHON } : {}),
      ocrLanguage: env.KI_OCR_LANGUAGE || 'eng',
      ...(env.KI_LANGUAGE ? { language: env.KI_LANGUAGE } : {}),
      glossary,
      pageVisionMaxPages: number(
        env.KI_PAGE_VISION_MAX_PAGES,
        8,
        'KI_PAGE_VISION_MAX_PAGES',
        0,
        20,
      ),
      pageVisionBudgetMs: number(
        env.KI_PAGE_VISION_BUDGET_MS,
        120000,
        'KI_PAGE_VISION_BUDGET_MS',
        1000,
        180000,
      ),
    },
    publicOrigin: env.KI_PUBLIC_ORIGIN,
    host: env.KI_HOST || '127.0.0.1',
    port: number(env.KI_PORT, 4318, 'KI_PORT', 1, 65535),
    intervalMs,
    leaseMs: number(env.KI_LEASE_MS, 60_000, 'KI_LEASE_MS', 1000, 600_000),
    pollMs: number(env.KI_POLL_MS, 1000, 'KI_POLL_MS', 100, 60_000),
  };
}
