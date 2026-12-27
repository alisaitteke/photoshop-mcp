import { ToolDefinition, ToolResult } from '../core/tool-registry.js';
import { PhotoshopConnection } from '../platform/connection.js';
import { PhotoshopAPIFactory, type PhotoshopAPI } from '../api/photoshop-api.js';
import { ExtendScriptSnippets } from '../api/extendscript.js';
import { BATCH_SCRIPT_TIMEOUT_MS, resolveScriptTimeoutMs } from '../platform/script-timeout.js';
import {
  createScriptJob,
  isReplyLost,
  settleScriptJob,
  wrapScriptJob,
} from '../platform/script-jobs.js';
import { atomicFailure, atomicSuccess } from './atomic-shared.js';

export function createActionTools(connection: PhotoshopConnection): ToolDefinition[] {
  return [
    {
      tool: {
        name: 'photoshop_play_action',
        description:
          'Play a named action from a named action set in the Actions panel. The action runs whatever steps were recorded; this tool does not limit them.\n\n' +
          'Use when: the user names an existing action and action set to replay.\n' +
          'Do NOT use when: no recorded action exists — use a photoshop_recipe_* tool or an atomic photoshop_* tool.\n' +
          'Do NOT use when: you need to run arbitrary JSX — use photoshop_execute_script.\n\n' +
          'Returns: the action result text.\n' +
          'Preconditions: actionName and actionSetName must match the Actions panel; an open document if the action expects one. Side effects: whatever the action recorded (it may delete layers, change pixels, or save). photoshop_undo reverts only the history steps the action left behind.',
        inputSchema: {
          type: 'object',
          properties: {
            actionName: {
              type: 'string',
              description: 'Name of the action to play',
            },
            actionSetName: {
              type: 'string',
              description: 'Name of the action set containing the action',
            },
          },
          required: ['actionName', 'actionSetName'],
        },
      },
      handler: async (args) => playAction(connection, args),
    },
    {
      tool: {
        name: 'photoshop_execute_script',
        description:
          'Execute custom ExtendScript (JSX) code inside Photoshop (advanced escape hatch).\n\n' +
          'Use when: no existing tool covers the operation and you can write safe JSX.\n' +
          'Do NOT use when: a recipe or atomic tool exists — prefer photoshop_recipe_* or photoshop_* tools.\n' +
          'Do NOT use when: painting a two-color gradient — use photoshop_fill_gradient. Document.gradients does not exist and throws "undefined is not an object".\n\n' +
          'Returns: script return value serialized as text/JSON.\n' +
          'IMPORTANT: Your code runs inside a wrapping IIFE. Use an explicit `return` to pass data back — ' +
          'a bare trailing expression returns undefined. Example: `return { ok: true };` ' +
          'Objects are serialized with toSource() and parsed automatically on macOS and Windows.\n' +
          'Background: pass background: true for anything that may take more than a minute. The call returns a job_id at once; follow it with photoshop_get_script_job. Inside the script, mcpProgress(done, total, "message") reports progress. Other tools wait until the job ends.\n' +
          'Long scripts: pass timeout_ms (up to 600000) so the default 30s budget does not kill the job.\n' +
          'Dialogs: scripts run with app.displayDialogs = DialogModes.NO, but some prompts still appear and block Photoshop until a person dismisses them. Always pass SaveOptions to doc.close() (a bare close() asks to save), and use doc.saveAs(file, options) instead of doc.save() on a document that has never been saved.\n' +
          'Preconditions: valid ExtendScript; active document if script expects one. Side effects: depends on code.',
        inputSchema: {
          type: 'object',
          properties: {
            code: {
              type: 'string',
              description: 'ExtendScript code to execute',
            },
            timeout_ms: {
              type: 'number',
              description:
                'Script timeout in milliseconds (default 30000, max 600000). Override with env PHOTOSHOP_SCRIPT_TIMEOUT. Use for long loops, batch jobs, or large documents.',
              minimum: 1000,
              maximum: 600000,
            },
            background: {
              type: 'boolean',
              description:
                'Return a job_id immediately instead of waiting for the result (default false). timeout_ms then defaults to 600000 and only limits how long the server waits for the reply; the job stays readable after that.',
              default: false,
            },
          },
          required: ['code'],
        },
      },
      handler: async (args) => executeCustomScript(connection, args),
    },
  ];
}

async function playAction(
  connection: PhotoshopConnection,
  args: Record<string, unknown>
): Promise<ToolResult> {
  const actionName = args.actionName as string;
  const actionSetName = args.actionSetName as string;

  try {
    const apiFactory = new PhotoshopAPIFactory(connection);
    const api = await apiFactory.createAPI();

    const script = ExtendScriptSnippets.playAction(actionName, actionSetName);
    await api.executeScript(script, BATCH_SCRIPT_TIMEOUT_MS);

    return {
      content: [
        {
          type: 'text' as const,
          text: `Action played: "${actionName}" from set "${actionSetName}"`,
        },
      ],
    };
  } catch (error) {
    return {
      content: [
        {
          type: 'text' as const,
          text: `Error playing action: ${error instanceof Error ? error.message : String(error)}`,
        },
      ],
      isError: true,
    };
  }
}

async function runScriptJob(
  api: PhotoshopAPI,
  jobId: string,
  script: string,
  timeoutMs: number
): Promise<unknown> {
  try {
    const result = await api.executeScript(wrapScriptJob(jobId, script), timeoutMs);
    await settleScriptJob(jobId, { ok: true, result }).catch(() => undefined);
    return result;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await settleScriptJob(jobId, { ok: false, error: message }).catch(() => undefined);
    throw error;
  }
}

function customScriptResult(result: unknown): ToolResult {
  return {
    content: [
      {
        type: 'text' as const,
        text: `Custom script executed\nResult: ${JSON.stringify(result)}`,
      },
    ],
  };
}

async function executeCustomScript(
  connection: PhotoshopConnection,
  args: Record<string, unknown>
): Promise<ToolResult> {
  const code = args.code as string;

  try {
    const apiFactory = new PhotoshopAPIFactory(connection);
    const api = await apiFactory.createAPI();

    const background = args.background === true;
    const timeoutMs = resolveScriptTimeoutMs(
      typeof args.timeout_ms === 'number'
        ? args.timeout_ms
        : background
          ? BATCH_SCRIPT_TIMEOUT_MS
          : undefined
    );
    const script = ExtendScriptSnippets.executeCustomScript(code);

    if (background) {
      const jobId = await createScriptJob(code);
      void runScriptJob(api, jobId, script, timeoutMs).catch(() => undefined);
      return atomicSuccess(
        `Script job ${jobId} started`,
        { job_id: jobId, state: 'queued' },
        'photoshop_get_script_job'
      );
    }

    // Job files only add recovery; a full or read-only temp folder must not stop the script.
    const jobId = await createScriptJob(code).catch(() => null);
    if (jobId === null) {
      const plain = await api.executeScript(script, timeoutMs);
      return customScriptResult(plain);
    }

    let result: unknown;
    try {
      result = await runScriptJob(api, jobId, script, timeoutMs);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!isReplyLost(message)) throw error;
      return atomicFailure({
        ok: false,
        code: 'extendscript_timeout',
        message: `${message}. No reply within ${timeoutMs}ms, but the script may still be running in Photoshop. Do not send it again: that could apply it twice. Call photoshop_get_script_job with job_id ${jobId} to get its progress and result.`,
        suggested_next_tool: 'photoshop_get_script_job',
        suggested_args: { job_id: jobId },
      });
    }

    return customScriptResult(result);
  } catch (error) {
    return {
      content: [
        {
          type: 'text' as const,
          text: `Error executing custom script: ${error instanceof Error ? error.message : String(error)}`,
        },
      ],
      isError: true,
    };
  }
}
