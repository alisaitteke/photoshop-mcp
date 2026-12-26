import { mkdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { ToolResult } from '../../core/tool-registry.js';
import type { PhotoshopConnection } from '../../platform/connection.js';
import { BATCH_SCRIPT_TIMEOUT_MS } from '../../platform/script-timeout.js';
import { jsStringLiteral } from '../../utils/js-string.js';
import { parseSnippetResult, runSnippet } from '../atomic-shared.js';
import { toolFailure, wrapInStandaloneScript } from '../recipes/_shared.js';

export type BatchStatus = 'ok' | 'unchanged' | 'skipped' | 'failed' | 'not_attempted';

export interface BatchItem {
  status: BatchStatus;
  error?: string;
  output?: string;
  [key: string]: unknown;
}

/** Layer names and error text can hold control characters that the JSON helper does not escape. */
export const CLEAN_TEXT_HELPER = `
function __mcp_clean(value) {
  return String(value).replace(/[\\x00-\\x1f]+/g, ' ');
}
function __mcp_error(e) {
  return __mcp_clean((e && e.message) || e);
}
`;

export function invalidArguments(message: string): ToolResult {
  return toolFailure({ ok: false, code: 'invalid_arguments', message });
}

export async function runBatchScript(
  connection: PhotoshopConnection,
  body: string
): Promise<Record<string, unknown>> {
  return runWrappedScript(connection, wrapInStandaloneScript(`${CLEAN_TEXT_HELPER}\n${body}`));
}

/** Throws only when Photoshop could not run the script; the script reports its own errors. */
export async function runWrappedScript(
  connection: PhotoshopConnection,
  script: string
): Promise<Record<string, unknown>> {
  const raw = await runSnippet(connection, script, BATCH_SCRIPT_TIMEOUT_MS);
  const parsed = parseSnippetResult(raw);
  if (!parsed) throw new Error(`Unparseable batch result: ${String(raw)}`);
  return parsed;
}

/** ExtendScript's File constructor URI-decodes its argument, so a literal % must be escaped. */
export function fileLiteral(path: string): string {
  return jsStringLiteral(path.replace(/%/g, '%25'));
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Same file regardless of symlinks, hard links or a case-insensitive disk. */
async function fileIdentity(path: string): Promise<string | null> {
  try {
    const info = await stat(path, { bigint: true });
    return `${info.dev}:${info.ino}`;
  } catch {
    return null;
  }
}

export class OutputGuard {
  private readonly names = new Set<string>();

  private constructor(
    readonly dir: string,
    private readonly overwrite: boolean,
    private readonly sources: Set<string>
  ) {}

  static async create(dir: string, overwrite: boolean, sources: string[]): Promise<OutputGuard> {
    await mkdir(dir, { recursive: true });
    const identities = await Promise.all(sources.map(fileIdentity));
    return new OutputGuard(
      dir,
      overwrite,
      new Set(identities.filter((id): id is string => id !== null))
    );
  }

  /** Reserve a name that no other item of this batch uses. */
  reserve(base: string, ext: string): string {
    let name = `${base}.${ext}`;
    for (let n = 2; this.names.has(this.key(name)); n++) name = `${base}-${n}.${ext}`;
    this.names.add(this.key(name));
    return join(this.dir, name);
  }

  async check(output: string): Promise<{ status: 'skipped' | 'failed'; error: string } | null> {
    const identity = await fileIdentity(output);
    if (identity === null) return null;
    if (this.sources.has(identity)) {
      return {
        status: 'failed',
        error: 'The output would overwrite a source file. Use another output_dir or name.',
      };
    }
    if (this.overwrite) return null;
    return {
      status: 'skipped',
      error: 'The output already exists. Pass overwrite: true to replace it.',
    };
  }

  private key(name: string): string {
    return name.normalize('NFC').toLowerCase();
  }
}

export function batchResult(
  verb: string,
  items: BatchItem[],
  details: Record<string, unknown> = {}
): ToolResult {
  const count = (status: BatchStatus) => items.filter((item) => item.status === status).length;
  const counts = {
    succeeded: count('ok'),
    unchanged: count('unchanged'),
    skipped: count('skipped'),
    failed: count('failed'),
    not_attempted: count('not_attempted'),
  };
  const summary = [
    `${verb} ${counts.succeeded} of ${items.length}`,
    ...(['unchanged', 'skipped', 'failed', 'not_attempted'] as const)
      .filter((key) => counts[key] > 0)
      .map((key) => `${counts[key]} ${key.replace('_', ' ')}`),
  ].join(', ');
  const nothingWorked =
    counts.failed > 0 && counts.succeeded + counts.skipped + counts.unchanged === 0;
  const firstError = items.find((item) => item.status === 'failed')?.error;
  const body = {
    ok: !nothingWorked,
    ...(nothingWorked
      ? { code: 'batch_failed', message: `${summary}. First error: ${firstError}` }
      : { summary }),
    details: { ...details, ...counts, items },
  };
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(body) }],
    ...(nothingWorked ? { isError: true } : {}),
  };
}
