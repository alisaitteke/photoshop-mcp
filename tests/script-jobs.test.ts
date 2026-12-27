import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync, appendFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PhotoshopConnection } from '../src/platform/connection.js';
import { withOptionalDocumentId } from '../src/core/document-target.js';
import { wrapToolHandler } from '../src/errors/envelope.js';
import {
  createScriptJob,
  listScriptJobs,
  readScriptJob,
  scriptJobsDir,
  settleScriptJob,
  wrapScriptJob,
} from '../src/platform/script-jobs.js';
import { BATCH_SCRIPT_TIMEOUT_MS } from '../src/platform/script-timeout.js';
import { createActionTools } from '../src/tools/action-tools.js';
import { createDocumentTools } from '../src/tools/document-tools.js';
import { createScriptJobTools } from '../src/tools/script-job-tools.js';

vi.mock('../src/platform/os-free-space.js', () => ({
  readOsDriveFreeBytes: async () => 500 * 1024 ** 3,
}));

/** Runs JSX like Photoshop would. `stopBefore` skips a file, as if the script were still going. */
function runJsx(script: string, stopBefore?: string): unknown {
  class FakeFile {
    encoding = '';
    lineFeed = '';
    private mode = '';
    private readonly path: string;
    constructor(uri: string) {
      this.path = decodeURI(uri);
    }
    open(mode: string): boolean {
      this.mode = mode;
      if (mode === 'w' && !this.skipped()) writeFileSync(this.path, '');
      return true;
    }
    write(text: string): void {
      if (!this.skipped()) (this.mode === 'a' ? appendFileSync : writeFileSync)(this.path, text);
    }
    close(): void {}
    private skipped(): boolean {
      return stopBefore !== undefined && this.path.endsWith(stopBefore);
    }
  }
  const context = vm.createContext({ File: FakeFile });
  vm.runInContext(
    `Object.defineProperty(Object.prototype, 'toSource', { value: function() { return '(' + JSON.stringify(this) + ')'; } });`,
    context
  );
  return vm.runInContext(`(function() { ${script} })()`, context);
}

const previousTmp = { TMPDIR: process.env.TMPDIR, TEMP: process.env.TEMP };
let root: string;

beforeEach(() => {
  // A space and a percent sign both need URI escaping before they reach File().
  root = mkdtempSync(join(tmpdir(), 'psmcp jobs 100% '));
  process.env.TMPDIR = root;
  process.env.TEMP = root;
});

afterEach(() => {
  for (const [key, value] of Object.entries(previousTmp)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(root, { recursive: true, force: true });
});

function connect(execute: (script: string, timeoutMs?: number) => Promise<unknown>) {
  const executeScript = vi.fn(execute);
  const connection = {
    ping: async () => true,
    getPhotoshopInfo: () => ({ version: '27.0.0', path: '/x', isRunning: true }),
    ensureDetected: async () => ({ version: '27.0.0', path: '/x', isRunning: true }),
    getVersion: async () => '27.0.0',
    executeScript,
  } as unknown as PhotoshopConnection;
  const handler = (name: string) => {
    const definition = [
      ...createActionTools(connection),
      ...createDocumentTools(connection),
      ...createScriptJobTools(),
    ].find((d) => d.tool.name === name)!;
    const wrapped = wrapToolHandler(name, definition.handler);
    return async (args: Record<string, unknown>) => {
      const result = await wrapped(args);
      const text = (result.content[0] as { text: string }).text;
      return { isError: result.isError === true, text, json: () => JSON.parse(text) };
    };
  };
  return { executeScript, handler };
}

describe('script job files', () => {
  it('records the result the script returned', async () => {
    const id = await createScriptJob('return { a: 1 };');
    expect(runJsx(wrapScriptJob(id, 'return { a: 1 };'))).toEqual({ a: 1 });
    expect(await readScriptJob(id)).toMatchObject({ state: 'done', result: { a: 1 } });
  });

  it('records the error and still throws it to the caller', async () => {
    const id = await createScriptJob('x');
    expect(() => runJsx(wrapScriptJob(id, 'throw new Error("line one\\nline two");'))).toThrow(
      'line one'
    );
    expect(await readScriptJob(id)).toMatchObject({
      state: 'failed',
      error: 'line one\nline two',
    });
  });

  it('accepts a script that ends in a line comment', async () => {
    const id = await createScriptJob('x');
    expect(runJsx(wrapScriptJob(id, 'return 5; // done'))).toBe(5);
  });

  it('reports the latest progress while running', async () => {
    const id = await createScriptJob('x');
    runJsx(
      wrapScriptJob(id, 'mcpProgress(1, 4, "a"); mcpProgress(2, 4, "çift\\nsatır");'),
      'result.txt'
    );
    expect(await readScriptJob(id)).toMatchObject({
      state: 'running',
      progress: { done: 2, total: 4, message: 'çift satır' },
    });
  });

  it('accepts a message without counts', async () => {
    const id = await createScriptJob('x');
    runJsx(wrapScriptJob(id, 'mcpProgress("saving");'), 'result.txt');
    const job = await readScriptJob(id);
    expect(job?.progress).toEqual({ message: 'saving', updated_ms_ago: expect.any(Number) });
  });

  it('does not take a half-written result as finished', async () => {
    const id = await createScriptJob('x');
    runJsx(wrapScriptJob(id, 'return 1;'), 'result.txt');
    writeFileSync(join(scriptJobsDir(), id, 'result.txt'), 'OK\n({a:');
    expect((await readScriptJob(id))?.state).toBe('running');
  });

  it('is queued until the script starts', async () => {
    const id = await createScriptJob('x');
    expect((await readScriptJob(id))?.state).toBe('queued');
  });

  it('warns against resending when the script was sent but has not started', async () => {
    const id = await createScriptJob('x');
    await settleScriptJob(id, { ok: false, error: 'Script execution timeout' });
    const job = await readScriptJob(id);
    expect(job?.state).toBe('queued');
    expect(job?.note).toMatch(/do not send it again/i);
  });

  it('fails a job that was dropped from the queue', async () => {
    const id = await createScriptJob('x');
    await settleScriptJob(id, {
      ok: false,
      error: 'Script timed out after 90000ms waiting in the execution queue',
    });
    expect((await readScriptJob(id))?.state).toBe('failed');
  });

  it('rejects ids that are not job ids', async () => {
    expect(await readScriptJob('../../etc')).toBeNull();
  });

  it('removes jobs older than a day', async () => {
    const id = await createScriptJob('old');
    await settleScriptJob(id, { ok: true, result: 1 });
    const metaPath = join(scriptJobsDir(), id, 'job.json');
    const meta = JSON.parse(readFileSync(metaPath, 'utf8'));
    writeFileSync(metaPath, JSON.stringify({ ...meta, created_at: Date.now() - 25 * 3600_000 }));
    utimesSync(metaPath, new Date(), new Date());
    await createScriptJob('new');
    expect(existsSync(metaPath)).toBe(false);
    expect(await listScriptJobs(10)).toHaveLength(1);
  });
});

describe('photoshop_execute_script jobs', () => {
  it('returns the script result for a normal run', async () => {
    const { handler } = connect(async (script) => runJsx(unwrap(script)));
    const result = await handler('photoshop_execute_script')({ code: 'return { ok: 1 };' });
    expect(result.text).toBe('Custom script executed\nResult: {"ok":1}');
  });

  it('returns a job id before the script ends, and status works while it runs', async () => {
    let finish: () => void = () => undefined;
    const { executeScript, handler } = connect(
      (script) =>
        new Promise((resolve) => {
          runJsx(unwrap(script), 'result.txt');
          finish = () => resolve(runJsx(unwrap(script)));
        })
    );
    const started = await handler('photoshop_execute_script')({
      code: 'mcpProgress(1, 2, "half"); return 7;',
      background: true,
    });
    const id = started.json().details.job_id;
    await vi.waitFor(() => expect(executeScript).toHaveBeenCalledTimes(1));
    expect(executeScript.mock.calls[0][1]).toBe(BATCH_SCRIPT_TIMEOUT_MS);

    const status = handler('photoshop_get_script_job');
    expect((await status({ job_id: id })).json().details).toMatchObject({
      state: 'running',
      progress: { done: 1, total: 2, message: 'half' },
    });

    const waiting = status({ job_id: id, wait_ms: 5000 });
    finish();
    expect((await waiting).json().details).toMatchObject({ state: 'done', result: 7 });
    expect(executeScript).toHaveBeenCalledTimes(1);
  });

  it('reports a background failure through the job', async () => {
    const { handler } = connect(async () => {
      throw new Error('Photoshop is not running');
    });
    const started = await handler('photoshop_execute_script')({ code: 'x', background: true });
    const id = started.json().details.job_id;
    const job = await handler('photoshop_get_script_job')({ job_id: id, wait_ms: 3000 });
    expect(job.json().details).toMatchObject({ state: 'failed', error: 'Photoshop is not running' });
  });

  it('after a timeout, names the job and lets the late result be read', async () => {
    let script = '';
    const { executeScript, handler } = connect(async (sent) => {
      if (sent.includes('__mcpJobWrite')) {
        script = unwrap(sent);
        runJsx(script, 'result.txt');
      }
      throw new Error('Script execution timeout');
    });
    const timedOut = await handler('photoshop_execute_script')({
      code: 'return "late";',
      timeout_ms: 2000,
    });
    const envelope = timedOut.json();
    expect(executeScript.mock.calls[0][1]).toBe(2000);
    expect(timedOut.isError).toBe(true);
    expect(envelope.code).toBe('extendscript_timeout');
    expect(envelope.message).toMatch(/may still be running/i);
    expect(envelope.message).toMatch(/do not send it again/i);
    expect(envelope.suggested_next_tool).toBe('photoshop_get_script_job');

    // Another tool that times out behind it points at the same job.
    const blocked = await handler('photoshop_get_document_info')({});
    expect(blocked.json().suggested_args).toEqual(envelope.suggested_args);

    runJsx(script);
    const job = await handler('photoshop_get_script_job')(envelope.suggested_args);
    expect(job.json().details).toMatchObject({ state: 'done', result: 'late' });
  });

  it('says a script dropped from the queue is safe to send again', async () => {
    const { handler } = connect(async () => {
      throw new Error('Script timed out after 90000ms waiting in the execution queue');
    });
    const result = await handler('photoshop_execute_script')({ code: 'return 1;' });
    expect(result.json().message).toMatch(/dropped before it was sent/i);
    expect(result.json().suggested_next_tool).toBe('photoshop_ping');
  });

  it('runs the script even when job files cannot be written', async () => {
    process.env.TMPDIR = join(root, 'file');
    process.env.TEMP = process.env.TMPDIR;
    writeFileSync(process.env.TMPDIR, '');
    const { handler } = connect(async () => 3);
    const result = await handler('photoshop_execute_script')({ code: 'return 3;' });
    expect(result.text).toContain('Result: 3');
  });
});

describe('photoshop_get_script_job', () => {
  it('lists recent jobs without results when no id is given', async () => {
    const id = await createScriptJob('return 1;');
    runJsx(wrapScriptJob(id, 'return 1;'));
    const { handler } = connect(async () => null);
    const { jobs } = (await handler('photoshop_get_script_job')({})).json().details;
    expect(jobs).toMatchObject([{ job_id: id, state: 'done', code_preview: 'return 1;' }]);
    expect(jobs[0]).not.toHaveProperty('result');
  });

  it('reports an unknown id', async () => {
    const { handler } = connect(async () => null);
    const result = await handler('photoshop_get_script_job')({ job_id: 'nope' });
    expect(result.isError).toBe(true);
    expect(result.json().code).toBe('invalid_arguments');
  });

  it('does not ask for a document id', () => {
    const tool = withOptionalDocumentId(createScriptJobTools()[0].tool);
    expect(tool.inputSchema.properties).not.toHaveProperty('document_id');
  });
});

/** The API layer wraps scripts in Photoshop-only globals; keep the job part. */
function unwrap(script: string): string {
  const from = script.indexOf('var __mcpJobWrite');
  const to = script.indexOf('throw __mcpJobError;');
  if (from < 0 || to < 0) return script;
  return `${script.slice(from, to)}throw __mcpJobError; }`;
}
