import type { Env, TaskResult } from './types';

const TASK = 'subscription-maintenance';
const ENDPOINT = 'https://icaiming.internal/api/internal/mail-maintenance';

/**
 * Cron-only task (not exposed via /run): triggers the main Worker's internal
 * mail maintenance endpoint through the MAIN_WORKER service binding.
 */
export async function runSubscriptionMaintenance(env: Env): Promise<TaskResult> {
  if (!env.MAIL_MAINTENANCE_TOKEN) {
    return { task: TASK, ok: 0, failed: 1, error: 'MAIL_MAINTENANCE_TOKEN is not configured' };
  }

  let response: Response;
  try {
    response = await env.MAIN_WORKER.fetch(ENDPOINT, {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.MAIL_MAINTENANCE_TOKEN}` },
    });
  } catch (error) {
    return { task: TASK, ok: 0, failed: 1, error: error instanceof Error ? error.message : String(error) };
  }

  if (!response.ok) {
    const detail = (await response.text().catch(() => '')).slice(0, 200);
    return {
      task: TASK,
      ok: 0,
      failed: 1,
      error: `main Worker returned ${response.status}${detail ? `: ${detail}` : ''}`,
    };
  }

  let summary: Record<string, unknown> = {};
  try {
    const parsed: unknown = await response.json();
    if (parsed && typeof parsed === 'object') summary = parsed as Record<string, unknown>;
  } catch {
    // Non-JSON success body: keep an empty summary.
  }
  console.log('[aggregator] subscription-maintenance', JSON.stringify(summary));
  return {
    task: TASK,
    ok: 1,
    failed: typeof summary.failed === 'number' ? summary.failed : 0,
  };
}
