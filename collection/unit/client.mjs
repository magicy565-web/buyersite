import { KnowledgeError, requireText } from '../agent/contracts.mjs';

/** Read-only client for another Agent. Use a viewer token supplied by its host. */
export function createKnowledgeClient({ baseUrl, token, fetchImpl = fetch, timeoutMs = 15_000 }) {
  const origin = new URL(baseUrl);
  if (
    origin.username ||
    origin.password ||
    origin.pathname !== '/' ||
    origin.search ||
    origin.hash ||
    (origin.protocol !== 'https:' &&
      !(
        origin.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname)
      ))
  )
    throw new KnowledgeError('INVALID_ORIGIN', 'Use a fixed HTTPS origin or loopback HTTP origin');
  requireText(token, 'token', 4096);
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 60_000)
    throw new KnowledgeError('INVALID_TIMEOUT', 'Use a timeout from one to sixty seconds');
  function entityQuery(entity) {
    requireText(entity, 'entity', 210);
    if (!/^(company|product):.+/.test(entity))
      throw new KnowledgeError('INVALID_ENTITY', 'Use company:id or product:id');
    return new URLSearchParams({ entity });
  }
  async function get(path, query) {
    const response = await fetchImpl(new URL(`${path}${query ? `?${query}` : ''}`, origin), {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'error',
      cache: 'no-store',
    });
    if (Number(response.headers.get('content-length')) > 8 * 1024 * 1024) {
      await response.body?.cancel();
      throw new KnowledgeError('RESPONSE_TOO_LARGE', 'Knowledge response exceeds 8 MiB');
    }
    const reader = response.body?.getReader();
    if (!reader)
      throw new KnowledgeError('INVALID_RESPONSE', 'Knowledge service returned an empty response');
    const chunks = [];
    let total = 0;
    let data;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.length;
        if (total > 8 * 1024 * 1024)
          throw new KnowledgeError('RESPONSE_TOO_LARGE', 'Knowledge response exceeds 8 MiB');
        chunks.push(value);
      }
      data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch (error) {
      await reader.cancel().catch(() => {});
      if (error instanceof KnowledgeError) throw error;
      throw new KnowledgeError(
        'INVALID_RESPONSE',
        'Knowledge service returned an invalid response',
      );
    } finally {
      reader.releaseLock();
    }
    if (!response.ok || data.ok !== true)
      throw new KnowledgeError(
        typeof data.error?.code === 'string' && /^[A-Z_0-9]{1,80}$/.test(data.error.code)
          ? data.error.code
          : 'KNOWLEDGE_UNAVAILABLE',
        'The knowledge service could not complete this read',
      );
    return data.data;
  }
  return {
    listEntities: () => get('/v1/entities'),
    getQuestions: ({ entity, limit = 3, offset = 0 }) => {
      if (
        !Number.isInteger(limit) ||
        limit < 1 ||
        limit > 100 ||
        !Number.isInteger(offset) ||
        offset < 0
      )
        throw new KnowledgeError('INVALID_INPUT', 'Use limit 1–100 and a nonnegative offset');
      const query = entityQuery(entity);
      query.set('limit', limit);
      query.set('offset', offset);
      return get('/v1/questions', query);
    },
    async readKnowledge({ entity, requireReady = true }) {
      if (typeof requireReady !== 'boolean')
        throw new KnowledgeError('INVALID_INPUT', 'requireReady must be boolean');
      const data = await get('/v1/knowledge/export', entityQuery(entity));
      if (
        data?.schema_version !== '1.0' ||
        !Array.isArray(data.facts) ||
        typeof data.ready !== 'boolean'
      )
        throw new KnowledgeError('UNSUPPORTED_SCHEMA', 'Unsupported knowledge export schema');
      if (requireReady && !data.ready)
        throw new KnowledgeError(
          'KNOWLEDGE_NOT_READY',
          'Resolve the open questions or source verification before using this entity as complete knowledge',
        );
      return data;
    },
  };
}

/** Definitions and dispatcher for an existing Agent/MCP host; no mutation capability. */
export function createKnowledgeReadTools(client) {
  const entity = {
    type: 'string',
    pattern: '^(company|product):.+',
    description: 'Registered entity key returned by knowledge_entities',
  };
  const schema = (properties, required) => ({
    type: 'object',
    properties,
    required,
    additionalProperties: false,
  });
  const definitions = [
    {
      name: 'knowledge_entities',
      description: 'List registered entities and their current completeness.',
      inputSchema: schema({}, []),
    },
    {
      name: 'knowledge_read',
      description:
        'Read current confirmed undisputed knowledge with original evidence. Incomplete knowledge is rejected by default.',
      inputSchema: schema({ entity, requireReady: { type: 'boolean', default: true } }, ['entity']),
    },
    {
      name: 'knowledge_questions',
      description: 'Read missing, conflicting or unverified information questions.',
      inputSchema: schema(
        {
          entity,
          limit: { type: 'integer', minimum: 1, maximum: 100 },
          offset: { type: 'integer', minimum: 0 },
        },
        ['entity'],
      ),
    },
  ];
  const handlers = {
    knowledge_entities: () => client.listEntities(),
    knowledge_read: (args) => client.readKnowledge(args),
    knowledge_questions: (args) => client.getQuestions(args),
  };
  return {
    definitions,
    call(name, args = {}) {
      const definition = definitions.find((row) => row.name === name);
      if (
        !definition ||
        !args ||
        typeof args !== 'object' ||
        Array.isArray(args) ||
        Object.keys(args).some((key) => !Object.hasOwn(definition.inputSchema.properties, key)) ||
        definition.inputSchema.required.some((key) => !Object.hasOwn(args, key))
      )
        throw new KnowledgeError('INVALID_TOOL_CALL', 'Unknown read tool or unsupported arguments');
      return handlers[name](args);
    },
  };
}
