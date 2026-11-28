// MCP stdio transport; protocol messages only on stdout. Host owns identity and role.
const entity = { type: 'string', pattern: '^(company|product):.+' };
const traceTarget = {
  type: 'string',
  pattern:
    '^(?:(?:company|product):.+|(?:material|process|facility|certification|application|capability):[a-f0-9]{32})$',
  description: 'Registered entity key or exact statement node key returned by knowledge_profile.',
};
const entities = { type: 'array', items: entity, minItems: 1, maxItems: 100 };
const search = {
  query: { type: 'string', minLength: 1, maxLength: 500 },
  entities,
  limit: { type: 'integer', minimum: 1, maximum: 30 },
};
const schema = (properties, required = []) => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
});
export function createMcpDispatcher({ hub, operations, allowRequests = false, ugc }) {
  const tools = [
    [
      'knowledge_search',
      'Retrieve current confirmed facts with evidence; reports bounded scope.',
      schema(search, ['query']),
      hub.search,
    ],
    [
      'knowledge_ask',
      'Extractive evidence answer; no generated facts or unsupported yes/no conclusion.',
      schema(search, ['query']),
      hub.ask,
    ],
    [
      'knowledge_profile',
      'Current confirmed enterprise or product profile with relationships and gaps.',
      schema({ entity }, ['entity']),
      hub.profile,
    ],
    [
      'knowledge_trace',
      'Trace two explicit confirmed directed relationships without asserting transitive facts.',
      schema({ from: entity, via: entity, to: traceTarget }, ['from', 'via', 'to']),
      hub.trace,
    ],
    [
      'knowledge_compare',
      'Compare exact field statements across explicit entities, preserving qualifications.',
      schema({ entities, field: { type: 'string', maxLength: 200 } }, ['entities', 'field']),
      hub.compare,
    ],
  ];
  if (allowRequests)
    tools.push(
      [
        'learning_request',
        'Submit a bounded learning need; never directly authorize a model action.',
        schema(
          {
            request_id: { type: 'string' },
            entity,
            field: { type: 'string' },
            question: { type: 'string' },
            priority: { type: 'integer', minimum: 1, maximum: 10 },
          },
          ['request_id', 'entity', 'field', 'question'],
        ),
        operations.request,
      ],
      [
        'learning_status',
        'Read only a demand created by this host actor.',
        schema({ id: { type: 'string' } }, ['id']),
        operations.status,
      ],
      [
        'learning_list',
        'List recent demands owned by this host actor.',
        schema({}),
        operations.list,
      ],
    );
  if (ugc) {
    const draftId = { type: 'string', maxLength: 128 };
    tools.push(
      [
        'draft_ugc_video',
        'Create a reviewable UGC storyboard and prompt from confirmed product facts and a reference image.',
        schema(
          {
            entity,
            reference_url: { type: 'string', format: 'uri', maxLength: 8192 },
            style: { enum: ['demo', 'unboxing', 'showcase', 'testimonial'] },
            duration: { enum: [5, 6, 8, 10] },
            size: { enum: ['9:16', '16:9'] },
          },
          ['entity', 'reference_url'],
        ),
        ugc.draft,
      ],
      [
        'generate_ugc_video',
        'Submit a UGC draft to Muse2API only after the user approves the final prompt and reference image.',
        schema(
          {
            draft_id: draftId,
            approved: { const: true },
            provider_id: { type: 'string', maxLength: 128 },
            prompt: { type: 'string', maxLength: 8000 },
          },
          ['draft_id', 'approved'],
        ),
        ugc.generate,
      ],
      [
        'get_ugc_video_status',
        'Get the video generation status and MP4 URL for an owned draft.',
        schema({ draft_id: draftId }, ['draft_id']),
        ugc.status,
      ],
    );
  }
  const definitions = tools.map(([name, description, inputSchema]) => ({
    name,
    description,
    inputSchema,
  }));
  const handlers = new Map(tools.map(([name, , , fn]) => [name, fn]));
  let negotiated = false,
    initialized = false;
  const supported = ['2025-06-18', '2025-03-26', '2024-11-05'];
  return async (message) => {
    const id = message?.id ?? null;
    const response = (result) => ({ jsonrpc: '2.0', id, result });
    const error = (code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });
    if (
      !message ||
      Array.isArray(message) ||
      message.jsonrpc !== '2.0' ||
      typeof message.method !== 'string' ||
      (id !== null && typeof id !== 'number' && typeof id !== 'string')
    )
      return error(-32600, 'Invalid Request');
    const notification = !Object.hasOwn(message, 'id');
    if (notification) {
      if (message.method === 'notifications/initialized' && negotiated) initialized = true;
      return null;
    }
    if (message.method === 'initialize') {
      if (negotiated || typeof message.params?.protocolVersion !== 'string')
        return error(-32602, 'Invalid initialize request');
      negotiated = true;
      return response({
        protocolVersion: supported.includes(message.params.protocolVersion)
          ? message.params.protocolVersion
          : supported[0],
        capabilities: { tools: {} },
        serverInfo: { name: 'buyersite-knowledge-hub', version: '0.5.0' },
      });
    }
    if (message.method === 'ping') return response({});
    if (!initialized) return error(-32002, 'Server not initialized');
    if (message.method === 'tools/list') return response({ tools: definitions });
    if (message.method !== 'tools/call') return error(-32601, 'Method not found');
    const definition = definitions.find((d) => d.name === message.params?.name);
    const args = message.params?.arguments ?? {};
    if (
      !definition ||
      !args ||
      typeof args !== 'object' ||
      Array.isArray(args) ||
      Object.keys(args).some((k) => !Object.hasOwn(definition.inputSchema.properties, k)) ||
      definition.inputSchema.required.some((k) => !Object.hasOwn(args, k))
    )
      return error(-32602, 'Invalid tool or arguments');
    try {
      const result = await handlers.get(definition.name)(args);
      return response({ content: [{ type: 'text', text: JSON.stringify(result) }] });
    } catch (e) {
      const code =
        typeof e?.code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(e.code)
          ? e.code
          : 'TOOL_FAILED';
      return response({ isError: true, content: [{ type: 'text', text: code }] });
    }
  };
}
export async function runStdio(dispatch, input = process.stdin, output = process.stdout) {
  const { once } = await import('node:events');
  const limit = 256 * 1024;
  const pending = Buffer.allocUnsafe(limit);
  let length = 0;
  let oversized = false;
  async function completeLine() {
    let response;
    if (oversized)
      response = {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Request too large' },
      };
    else {
      let message;
      try {
        message = JSON.parse(pending.subarray(0, length).toString('utf8'));
      } catch {
        response = { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } };
      }
      if (!response) {
        try {
          response = await dispatch(message);
        } catch {
          response = {
            jsonrpc: '2.0',
            id: null,
            error: { code: -32603, message: 'Internal error' },
          };
        }
      }
    }
    if (response && !output.write(JSON.stringify(response) + '\n')) await once(output, 'drain');
    length = 0;
    oversized = false;
  }
  // Bound storage while receiving a line, not after readline has accumulated it.
  // Discard an oversized frame through its newline and then accept the next one.
  for await (const value of input) {
    const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
    let offset = 0;
    while (offset < chunk.length) {
      const newline = chunk.indexOf(10, offset);
      const end = newline === -1 ? chunk.length : newline;
      const bytes = end - offset;
      if (!oversized) {
        if (length + bytes > limit) {
          oversized = true;
          length = 0;
        } else {
          chunk.copy(pending, length, offset, end);
          length += bytes;
        }
      }
      offset = end + (newline === -1 ? 0 : 1);
      if (newline !== -1) await completeLine();
    }
  }
  if (length || oversized) await completeLine();
}
