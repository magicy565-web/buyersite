import { createVisualBrief, validateDesignSystem } from './director.mjs';
import { getArtDirectionOptions } from './art-directions.mjs';

const DEFAULT_ENDPOINT = 'https://api.openai.com/v1/chat/completions';
const fail = (code) => { const error = new Error(code); error.code = code; throw error; };
const closedObject = (properties) => ({ type: 'object', additionalProperties: false, required: Object.keys(properties), properties });
const stringFields = (...names) => closedObject(Object.fromEntries(names.map((name) => [name, { type: 'string' }])));

function bounded(value, max, name) {
  if (typeof value !== 'string' || !value.trim() || value.length > max) fail('INVALID_' + name.toUpperCase());
  return value.trim();
}

export function createDesignModelAdapter({
  apiKey = process.env.BUYERSITE_MODEL_API_KEY,
  endpoint = process.env.BUYERSITE_MODEL_ENDPOINT || DEFAULT_ENDPOINT,
  model = process.env.BUYERSITE_MODEL_NAME,
  fetchImpl = globalThis.fetch,
  timeoutMs = 45000,
} = {}) {
  if (typeof fetchImpl !== 'function') fail('FETCH_UNAVAILABLE');
  if (!apiKey) fail('MODEL_API_KEY_REQUIRED');
  const url = new URL(endpoint);
  if (url.protocol !== 'https:' || url.username || url.password) fail('MODEL_ENDPOINT_MUST_BE_HTTPS');
  const modelName = bounded(model || 'gpt-4.1', 100, 'model_name');

  async function requestJson({ system, user, schemaName, schema, maxTokens = 5000 }) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchImpl(url, {
        method: 'POST',
        headers: { authorization: 'Bearer ' + apiKey, 'content-type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({
          model: modelName,
          temperature: 0.7,
          max_tokens: maxTokens,
          response_format: {
            type: 'json_schema',
            json_schema: { name: schemaName, strict: true, schema },
          },
          messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
        }),
      });
      if (!response.ok) fail('MODEL_HTTP_' + response.status);
      const payload = await response.json();
      const text = payload?.choices?.[0]?.message?.content;
      if (typeof text !== 'string' || !text.trim()) fail('MODEL_EMPTY_RESPONSE');
      try { return JSON.parse(text); } catch { fail('MODEL_INVALID_JSON'); }
    } catch (error) {
      if (error.name === 'AbortError') fail('MODEL_TIMEOUT');
      throw error;
    } finally {
      clearTimeout(timeout);
    }
  }

  return Object.freeze({
    async generateDesignSystem(input) {
      const brief = createVisualBrief(input);
      const siteType = input.siteType || 'creative';
      const options = getArtDirectionOptions(siteType);
      const designSchema = {
        type: 'object',
        additionalProperties: false,
        required: ['version', 'identity', 'tokens', 'type', 'layout', 'components', 'motion'],
        properties: {
          version: { const: '1.0.0' },
          identity: { type: 'object', additionalProperties: false, required: ['name','industry','audience','artDirection','references'], properties: {
            name: { type: 'string' }, industry: { type: 'string' }, audience: { type: 'string' }, artDirection: { type: 'string' },
            references: { type: 'array', items: { type: 'string' } }
          }},
          tokens: { type: 'object', additionalProperties: false, required: ['colors','spacing','radii','shadows','borders'], properties: {
            colors: stringFields('canvas', 'ink', 'brand', 'accent', 'muted'),
            spacing: stringFields('xs', 'sm', 'md', 'lg'),
            radii: stringFields('sm', 'md', 'lg'),
            shadows: stringFields('soft', 'raised'),
            borders: stringFields('subtle', 'strong')
          }},
          type: { type: 'object', additionalProperties: false, required: ['display','heading','body','label','scale'], properties: {
            display: { type: 'string' }, heading: { type: 'string' }, body: { type: 'string' }, label: { type: 'string' },
            scale: { type: 'array', items: { type: 'string' }, minItems: 5, maxItems: 9 }
          }},
          layout: { type: 'object', additionalProperties: false, required: ['maxWidth','grid','breakpoints','pageRhythm'], properties: {
            maxWidth: { type: 'string' }, grid: { type: 'string', enum: ['editorial','bento','asymmetric','commerce','portfolio','saas'] },
            breakpoints: closedObject({ mobile: { type: 'integer' }, tablet: { type: 'integer' }, desktop: { type: 'integer' } }),
            pageRhythm: { type: 'string' }
          }},
          components: { type: 'array', items: { type: 'string' }, minItems: 4, maxItems: 32 },
          motion: { type: 'object', additionalProperties: false, required: ['principle','reducedMotion'], properties: {
            principle: { type: 'string' }, reducedMotion: { const: true }
          }}
        }
      };
      const result = await requestJson({
        schemaName: 'buyersite_design_system_v1',
        schema: designSchema,
        system: 'You are a senior art director and design systems architect. Produce an original, coherent website design system. Return only schema-conforming JSON. Use valid six-digit hex colors, rem/px spacing and radii, safe CSS box-shadow strings, and simple border tokens. Do not include executable code.',
        user: JSON.stringify({ brief, siteType, artDirectionOptions: options }),
      });
      return validateDesignSystem(result);
    },
  });
}
