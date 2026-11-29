export class AdapterError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}
export function requireThat(condition, code) {
  if (!condition) throw new AdapterError(code);
}
export async function fetchJson(url, options = {}, fetchFn = fetch, maximum = 2_000_000) {
  let response;
  try {
    response = await fetchFn(url, {
      ...options,
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
      headers: { accept: 'application/json', ...options.headers },
    });
  } catch {
    throw new AdapterError('UPSTREAM_UNAVAILABLE');
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new AdapterError('UPSTREAM_HTTP_' + response.status);
  }
  requireThat(/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') || ''), 'UPSTREAM_NOT_JSON');
  const reader = response.body?.getReader();
  requireThat(reader, 'UPSTREAM_EMPTY');
  let size = 0;
  const chunks = [];
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      requireThat(size <= maximum, 'UPSTREAM_TOO_LARGE');
      chunks.push(value);
    }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  } catch (error) {
    if (error instanceof AdapterError) throw error;
    throw new AdapterError('UPSTREAM_INVALID_JSON');
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
export function canonicalPath(value) {
  requireThat(typeof value === 'string' && value.length <= 240 &&
    /^\/(?!\/)[a-z0-9/_-]*$/i.test(value), 'INVALID_PAGE_PATH');
  return value.replace(/\/+$/, '') || '/';
}
export function boundedString(value, maximum, code = 'INVALID_INPUT') {
  requireThat(typeof value === 'string' && value.trim().length > 0 &&
    value.length <= maximum, code);
  return value.trim();
}
