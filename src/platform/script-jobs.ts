import { randomBytes } from 'node:crypto';
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseExtendScriptPayload } from '../utils/extendscript-result.js';
import { jsStringLiteral } from '../utils/js-string.js';
import { isScriptTimeoutError } from './script-timeout.js';

/**
 * Killing osascript/cscript drops the reply but not the JSX inside Photoshop,
 * and Photoshop answers nothing else until that JSX ends. So the script records
 * its own start, progress and result in files, and job status only reads files.
 */

const JOB_ID_PATTERN = /^[0-9a-f]{12}$/;
const KEEP_JOBS_MS = 24 * 60 * 60 * 1000;
const KEEP_JOBS_COUNT = 100;
const CODE_PREVIEW_CHARS = 80;

const META_FILE = 'job.json';
const STARTED_FILE = 'started.txt';
const PROGRESS_FILE = 'progress.txt';
const RESULT_FILE = 'result.txt';
/** Last line of a complete result file; without it the write is still going on. */
const RESULT_END = 'END';

export type ScriptJobState = 'queued' | 'running' | 'done' | 'failed';

interface ScriptJobMeta {
  id: string;
  created_at: number;
  pid: number;
  code_preview: string;
  /** The wait ended without a reply; the script may still run in Photoshop. */
  detached?: boolean;
  settled?: { ok: true; result: unknown } | { ok: false; error: string };
}

export interface ScriptJobStatus {
  job_id: string;
  state: ScriptJobState;
  created_at: string;
  code_preview: string;
  elapsed_ms?: number;
  progress?: { done?: number; total?: number; message?: string; updated_ms_ago: number };
  result?: unknown;
  error?: string;
  note?: string;
}

/** Unfinished jobs of this process, so a timeout elsewhere can name the script in the way. */
const openJobs = new Set<string>();

export function scriptJobsDir(): string {
  return join(tmpdir(), 'photoshop-mcp-jobs');
}

function jobFile(id: string, name: string): string {
  return join(scriptJobsDir(), id, name);
}

async function writeMeta(meta: ScriptJobMeta): Promise<void> {
  const target = jobFile(meta.id, META_FILE);
  const partial = `${target}.part`;
  await writeFile(partial, JSON.stringify(meta), { encoding: 'utf8', mode: 0o600 });
  await rename(partial, target);
}

async function readMeta(id: string): Promise<ScriptJobMeta | null> {
  try {
    return JSON.parse(await readFile(jobFile(id, META_FILE), 'utf8')) as ScriptJobMeta;
  } catch {
    return null;
  }
}

async function readJobText(id: string, name: string): Promise<{ text: string; at: number } | null> {
  try {
    const path = jobFile(id, name);
    const [text, info] = await Promise.all([readFile(path, 'utf8'), stat(path)]);
    return { text: text.replace(/^\uFEFF/, ''), at: info.mtimeMs };
  } catch {
    return null;
  }
}

async function listMetas(): Promise<ScriptJobMeta[]> {
  const names = await readdir(scriptJobsDir()).catch(() => [] as string[]);
  const metas = await Promise.all(names.filter((n) => JOB_ID_PATTERN.test(n)).map(readMeta));
  return metas
    .filter((meta): meta is ScriptJobMeta => meta !== null)
    .sort((a, b) => b.created_at - a.created_at);
}

async function pruneJobs(): Promise<void> {
  const oldest = Date.now() - KEEP_JOBS_MS;
  const stale = (await listMetas()).filter(
    (meta, index) =>
      !openJobs.has(meta.id) && (index >= KEEP_JOBS_COUNT || meta.created_at < oldest)
  );
  await Promise.all(
    stale.map((meta) => rm(join(scriptJobsDir(), meta.id), { recursive: true, force: true }))
  );
}

export async function createScriptJob(code: string): Promise<string> {
  await pruneJobs().catch(() => undefined);
  const id = randomBytes(6).toString('hex');
  await mkdir(join(scriptJobsDir(), id), { recursive: true, mode: 0o700 });
  await writeMeta({
    id,
    created_at: Date.now(),
    pid: process.pid,
    code_preview: code.trim().replace(/\s+/g, ' ').slice(0, CODE_PREVIEW_CHARS),
  });
  openJobs.add(id);
  return id;
}

/** ExtendScript body that runs `code` and records what happens in the job folder. */
export function wrapScriptJob(id: string, code: string): string {
  // File() reads "%" as a URI escape, so the path has to be passed as a URI.
  const base = encodeURI(join(scriptJobsDir(), id).replace(/\\/g, '/') + '/');
  return `
    var __mcpJobWrite = function(name, mode, text) {
      try {
        var file = new File(${jsStringLiteral(base)} + name);
        file.encoding = 'UTF-8';
        file.lineFeed = 'Unix';
        if (!file.open(mode)) return;
        file.write(text);
        file.close();
      } catch (e) {}
    };
    var mcpProgress = function(done, total, message) {
      if (typeof done !== 'number') { message = done; done = ''; total = ''; }
      if (typeof total !== 'number') { if (total !== undefined && message === undefined) message = total; total = ''; }
      var text = message === undefined || message === null ? '' : String(message).replace(/[\\r\\n\\t]+/g, ' ');
      __mcpJobWrite('${PROGRESS_FILE}', 'a', done + '\\t' + total + '\\t' + text + '\\n');
    };
    __mcpJobWrite('${STARTED_FILE}', 'w', 'started');
    try {
      var __mcpJobResult = (function() {
        ${code}
      })();
      var __mcpJobText = typeof __mcpJobResult === 'object' && __mcpJobResult !== null && __mcpJobResult.toSource
        ? __mcpJobResult.toSource()
        : String(__mcpJobResult);
      __mcpJobWrite('${RESULT_FILE}', 'w', 'OK\\n' + __mcpJobText + '\\n${RESULT_END}');
      return __mcpJobResult;
    } catch (__mcpJobError) {
      __mcpJobWrite('${RESULT_FILE}', 'w', 'ERROR\\n' + (__mcpJobError.message || String(__mcpJobError)) + '\\n${RESULT_END}');
      throw __mcpJobError;
    }
  `;
}

function parseResultFile(text: string): ScriptJobMeta['settled'] | null {
  const lines = text.split(/\r?\n/);
  if (lines.length < 3 || lines[lines.length - 1] !== RESULT_END) return null;
  const body = lines.slice(1, -1).join('\n');
  return lines[0] === 'OK'
    ? { ok: true, result: parseExtendScriptPayload(body) }
    : { ok: false, error: body };
}

function parseProgress(
  text: string
): Omit<NonNullable<ScriptJobStatus['progress']>, 'updated_ms_ago'> | null {
  // The text after the last newline is a line Photoshop is still writing.
  const line = text.split(/\r?\n/).slice(0, -1).pop();
  if (line === undefined) return null;
  const [done, total, ...message] = line.split('\t');
  return {
    ...(done ? { done: Number(done) } : {}),
    ...(total ? { total: Number(total) } : {}),
    ...(message.join(' ') ? { message: message.join(' ') } : {}),
  };
}

/** Record how the executor call for this job ended. */
export async function settleScriptJob(
  id: string,
  outcome: { ok: true; result: unknown } | { ok: false; error: string }
): Promise<void> {
  const meta = await readMeta(id);
  if (!meta) {
    openJobs.delete(id);
    return;
  }
  if (!outcome.ok && isReplyLost(outcome.error)) {
    await writeMeta({ ...meta, detached: true });
    return;
  }
  openJobs.delete(id);
  await writeMeta({ ...meta, settled: outcome });
}

/** A queue-wait timeout is excluded: that script was dropped before it was sent. */
export function isReplyLost(message: string): boolean {
  return isScriptTimeoutError(message) && !isNeverSent(message);
}

export function isNeverSent(message: string): boolean {
  return /waiting in the execution queue/i.test(message);
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function noteFor(meta: ScriptJobMeta, started: boolean): string | undefined {
  if (started) {
    return meta.detached
      ? 'The server stopped waiting for a reply, but the script did start and its result will still appear here. If Photoshop was closed or crashed since, it never will.'
      : undefined;
  }
  if (meta.detached) {
    return 'The script was sent but Photoshop has not begun it (busy, or a dialog is open). It can still run once Photoshop is free, so do not send it again.';
  }
  if (!isProcessAlive(meta.pid)) {
    return 'The MCP server that queued this job has exited. The script will not run unless Photoshop had already received it.';
  }
  return 'Waiting for an earlier script to finish.';
}

export async function readScriptJob(id: string): Promise<ScriptJobStatus | null> {
  if (!JOB_ID_PATTERN.test(id)) return null;
  const meta = await readMeta(id);
  if (!meta) return null;

  const [started, progressFile, resultFile] = await Promise.all([
    readJobText(id, STARTED_FILE),
    readJobText(id, PROGRESS_FILE),
    readJobText(id, RESULT_FILE),
  ]);
  const recorded = resultFile ? parseResultFile(resultFile.text) : null;
  const settled = recorded ?? meta.settled;
  if (settled) openJobs.delete(id);

  const progress = progressFile ? parseProgress(progressFile.text) : null;
  const end = recorded && resultFile ? resultFile.at : Date.now();
  const base = {
    job_id: id,
    created_at: new Date(meta.created_at).toISOString(),
    code_preview: meta.code_preview,
    ...(started ? { elapsed_ms: Math.max(0, Math.round(end - started.at)) } : {}),
    ...(progress && progressFile
      ? {
          progress: {
            ...progress,
            updated_ms_ago: Math.max(0, Math.round(Date.now() - progressFile.at)),
          },
        }
      : {}),
  };

  if (settled) {
    return settled.ok
      ? { ...base, state: 'done', result: settled.result }
      : { ...base, state: 'failed', error: settled.error };
  }
  const note = noteFor(meta, started !== null);
  return { ...base, state: started ? 'running' : 'queued', ...(note ? { note } : {}) };
}

/** Newest first, without results. */
export async function listScriptJobs(limit: number): Promise<ScriptJobStatus[]> {
  const metas = (await listMetas()).slice(0, limit);
  const jobs = await Promise.all(metas.map((meta) => readScriptJob(meta.id)));
  return jobs
    .filter((job): job is ScriptJobStatus => job !== null)
    .map(({ result: _result, ...job }) => job);
}

/** The script Photoshop is busy with, if this process sent it. */
export async function findRunningScriptJob(): Promise<ScriptJobStatus | null> {
  for (const id of openJobs) {
    const job = await readScriptJob(id);
    if (job?.state === 'running') return job;
  }
  return null;
}

/** Poll until the job ends or `waitMs` passes. */
export async function waitForScriptJob(
  id: string,
  waitMs: number,
  pollMs = 500
): Promise<ScriptJobStatus | null> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    const job = await readScriptJob(id);
    const left = deadline - Date.now();
    if (!job || job.state === 'done' || job.state === 'failed' || left <= 0) return job;
    await new Promise((resolve) => setTimeout(resolve, Math.min(pollMs, left)));
  }
}
