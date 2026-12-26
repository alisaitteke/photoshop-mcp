import { ToolDefinition, ToolResult } from '../core/tool-registry.js';
import { listScriptJobs, waitForScriptJob } from '../platform/script-jobs.js';
import { atomicFailure, atomicSuccess } from './atomic-shared.js';

const MAX_WAIT_MS = 30_000;
const LIST_LIMIT = 10;

export function createScriptJobTools(): ToolDefinition[] {
  return [
    {
      tool: {
        name: 'photoshop_get_script_job',
        description:
          'Check a photoshop_execute_script job: state, progress and result. Reads files the script writes, so it answers while Photoshop is busy.\n\n' +
          'Use when: photoshop_execute_script ran with background: true, or it timed out and you need the outcome.\n' +
          'Do NOT use when: checking whether Photoshop is free — use photoshop_ping.\n\n' +
          'Returns: JSON { ok, summary, details: { job_id, state: queued | running | done | failed, elapsed_ms, progress, result, error, note } }. Without job_id: details.jobs, the 10 newest jobs without results. ok: true means the lookup worked; read state for the script itself.\n' +
          'Preconditions: none. Jobs are kept for 24 hours. Side effects: none.',
        inputSchema: {
          type: 'object',
          properties: {
            job_id: {
              type: 'string',
              description:
                'Job id from photoshop_execute_script or its timeout error. Omit to list recent jobs.',
            },
            wait_ms: {
              type: 'number',
              description:
                'Wait up to this long for the job to end before answering (default 0, max 30000). Better than calling in a tight loop.',
              minimum: 0,
              maximum: MAX_WAIT_MS,
            },
          },
        },
      },
      handler: async (args) => getScriptJob(args),
    },
  ];
}

async function getScriptJob(args: Record<string, unknown>): Promise<ToolResult> {
  const id = typeof args.job_id === 'string' ? args.job_id.trim() : '';
  if (!id) {
    const jobs = await listScriptJobs(LIST_LIMIT);
    return atomicSuccess(
      jobs.length === 0
        ? 'No script jobs in the last 24 hours'
        : `${jobs.length} recent script jobs`,
      { jobs },
      jobs.length === 0 ? 'photoshop_execute_script' : 'photoshop_get_script_job'
    );
  }

  const waitMs =
    typeof args.wait_ms === 'number' && Number.isFinite(args.wait_ms)
      ? Math.min(MAX_WAIT_MS, Math.max(0, args.wait_ms))
      : 0;
  const job = await waitForScriptJob(id, waitMs);
  if (!job) {
    return atomicFailure({
      ok: false,
      code: 'invalid_arguments',
      message: `No script job with id "${id}". Jobs are kept for 24 hours. Call photoshop_get_script_job without job_id to list recent jobs.`,
      suggested_next_tool: 'photoshop_get_script_job',
    });
  }

  const finished = job.state === 'done' || job.state === 'failed';
  return atomicSuccess(
    `Script job ${job.job_id} is ${job.state}`,
    { ...job },
    finished ? 'photoshop_get_state' : 'photoshop_get_script_job'
  );
}
