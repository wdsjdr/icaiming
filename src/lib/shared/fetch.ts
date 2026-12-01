const requests = new Map<string, Promise<unknown>>();
export function fetchData<T>(name: string): Promise<T> {
  if (!requests.has(name)) requests.set(name, fetch(`/api/${name}`, { signal: AbortSignal.timeout(10000) }).then(async (response) => {
    if (!response.ok) { const error = new Error('读取失败') as Error & { status?: number }; error.status = response.status; throw error; }
    return response.json();
  }).catch((error) => { requests.delete(name); throw error; }));
  return requests.get(name) as Promise<T>;
}
// Aggregator-managed collections may not exist until the Worker has run; a 404 means "no data yet", not an error.
export async function fetchOptional<T>(name: string): Promise<T | null> {
  try { return await fetchData<T>(name); }
  catch (error) { if ((error as { status?: number }).status === 404) return null; throw error; }
}