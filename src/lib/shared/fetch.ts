export type FetchFailure = Error & { kind: 'network' | 'timeout' | 'http' | 'parse'; status?: number; cause?: unknown };
function failure(kind: FetchFailure['kind'], message: string, extra: { status?: number; cause?: unknown } = {}) {
  const error = new Error(message) as FetchFailure; error.kind = kind;
  if (extra.status !== undefined) error.status = extra.status;
  if (extra.cause !== undefined) error.cause = extra.cause;
  return error;
}
// Errors thrown by fetch itself carry no status: keep the cause so the UI can tell offline from slow.
function classify(error: unknown): FetchFailure {
  if (error instanceof Error && (error as FetchFailure).kind) return error as FetchFailure;
  if (typeof DOMException !== 'undefined' && error instanceof DOMException && (error.name === 'TimeoutError' || error.name === 'AbortError')) return failure('timeout', '读取超时', { cause: error });
  if (error instanceof TypeError) return failure('network', '网络连接失败', { cause: error });
  return failure('network', '读取失败', { cause: error });
}
const requests = new Map<string, Promise<unknown>>();
export function fetchData<T>(name: string): Promise<T> {
  if (!requests.has(name)) requests.set(name, fetch(`/api/${name}`, { signal: AbortSignal.timeout(10000) }).then(async (response) => {
    if (!response.ok) throw failure('http', '读取失败', { status: response.status });
    try { return await response.json(); }
    catch (cause) { throw failure('parse', '内容解析失败', { cause }); }
  }).catch((error) => { requests.delete(name); throw classify(error); }));
  return requests.get(name) as Promise<T>;
}
// Aggregator-managed collections may not exist until the Worker has run; a 404 means "no data yet", not an error.
export async function fetchOptional<T>(name: string): Promise<T | null> {
  try { return await fetchData<T>(name); }
  catch (error) { if ((error as { status?: number }).status === 404) return null; throw error; }
}
